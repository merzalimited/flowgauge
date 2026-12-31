// The saved-settings exchange: live Dates/Sets, stored strings/arrays and untrusted reads.
/**
 * @typedef {Partial<Pick<ForecastState, 'completionRule'|'abandonedRule'|'throughputPeriod'|'childSplitExclusion'|'excludeContainers'|'systemLTExcludeUnworked'|'slashDateOverride'|'activeTab'|'dateRange'>>} DatasetView
 * @typedef {{[K in keyof SavedSettings]?: unknown} & {excludeTasksSubtasks?: unknown, leadTimeMode?: unknown}} RawSavedSettings
 * @typedef {{filters: Record<string, unknown[]>, dateRange: {from: string|null, to: string|null},
 *   completionRule: unknown, abandonedRule: unknown, throughputPeriod: unknown,
 *   slashDateOverride: 'mdy'|'dmy'|null, childSplitExclusion: unknown, excludeContainers: unknown,
 *   systemLTExcludeUnworked: unknown, activeTab: unknown, statusCategoriesById: Record<string, unknown>,
 *   statusIdNames: Record<string, unknown>, workflowDefinition: unknown, githubLabelTypes: Record<string, unknown>|null}} SavedSettings
 * @typedef {{slashDateOverride: 'mdy'|'dmy'|null, dateRange: ForecastDateWindow,
 *   workflowDefinition: LiveWorkflow, stored: Record<string, string|null>}} DatasetSettingsStash
 */

// Capture the settings layer of state. We don't serialise the parsed rows —
// they get regenerated from CSV text on load. Sets become arrays for JSON.
/** @returns {SavedSettings} */
function captureSnapshotSettings() {
  /** @type {Record<string, unknown[]>} */
  const filters = {};
  Object.entries(state.filters || {}).forEach(([k, set]) => { filters[k] = [...set]; });
  return {
    filters,
    dateRange: {
      from: state.dateRange.from ? state.dateRange.from.toISOString() : null,
      to: state.dateRange.to ? state.dateRange.to.toISOString() : null,
    },
    completionRule: state.completionRule,
    abandonedRule: state.abandonedRule,
    throughputPeriod: state.throughputPeriod,
    // The user's M/d⇄d/M re-parse choice, so a restored snapshot reads dates as saved
    // (null ⇒ follow detection). Re-applied BEFORE the restore re-parse in loadSnapshot.
    slashDateOverride: state.slashDateOverride,
    childSplitExclusion: state.childSplitExclusion,
    excludeContainers: state.excludeContainers,
    systemLTExcludeUnworked: state.systemLTExcludeUnworked,
    activeTab: state.activeTab,
    statusCategoriesById: { ...state.statusCategoriesById },
    statusIdNames: { ...state.statusIdNames },
    // The full ordered stage definition (stage order/names/merges/categories) —
    // data the flat statusCategoriesById can't carry. Plain JSON; the function
    // state.stageIndexOf is NOT serialised (it's rebuilt from the definition).
    // Restored via state.pendingWorkflowDefinition in loadSnapshot.
    workflowDefinition: state.workflowDefinition
      ? /** @type {unknown} */ (JSON.parse(JSON.stringify(state.workflowDefinition)))
      : null,
    // The GitHub label-to-type mapping in force (plain object); restored via
    // state.pendingGithubLabelTypes, sanitised in normalizeRows.
    githubLabelTypes: state.githubLabelTypes ? Object.fromEntries(state.githubLabelTypes.map) : null,
  };
}

// The sub-task exclusion a Snapshot's settings name, or null when they name none and the current
// setting stays. The stored value is untrusted, so only a listed setting is taken as is; a
// Snapshot saved while the setting was an on/off switch carries `excludeTasksSubtasks` instead.
/** @param {RawSavedSettings} settings @returns {unknown} */
function snapshotChildSplitExclusion(settings) {
  if (CHILD_SPLIT_EXCLUSIONS.includes(settings.childSplitExclusion)) return settings.childSplitExclusion;
  if (settings.excludeTasksSubtasks != null) return settings.excludeTasksSubtasks ? 'tasks-by-name' : 'none';
  return null;
}

/** @param {LiveWorkflow|null|undefined} def */
function cloneWorkflowDefinition(def) {
  return {
    stages: ((def && def.stages) || []).map(st => ({
      id: st.id, name: st.name, category: st.category, statuses: [...st.statuses],
    })),
    commitmentStageIndex: def ? def.commitmentStageIndex : 0,
    doneStageIndex: def ? def.doneStageIndex : 0,
  };
}

/** @param {LiveWorkflow} def @returns {LiveWorkflow} */
function recomputeStageBoundaries(def) {
  const firstNonTodo = def.stages.findIndex(s => s.category !== 'todo');
  const firstDone = def.stages.findIndex(s => s.category === 'done');
  def.commitmentStageIndex = firstNonTodo < 0 ? def.stages.length : firstNonTodo;
  def.doneStageIndex = firstDone < 0 ? def.stages.length : firstDone;
  return def;
}

// A persisted/restored definition must still PARTITION the detected status set —
// every detected key in exactly one stage, no extras, every category valid — or a
// consumer querying a status would get no category and a metric would blank. If it
// fails (corruption, schema drift, a status set that no longer matches), the caller
// falls back to the freshly-seeded default.
/** @param {unknown} def @param {readonly string[]|null|undefined} detectedKeys @returns {def is ValidatedWorkflow} */
function validateWorkflowDefinition(def, detectedKeys) {
  /** @type {{stages?: unknown}} */
  const candidate = Object(def);
  if (!def || !Array.isArray(candidate.stages) || candidate.stages.length === 0) return false;
  /** @type {readonly unknown[]} */
  const stages = candidate.stages;
  /** @type {readonly unknown[]} */
  const categories = WORKFLOW_CANON_CATEGORIES;
  const want = new Set((detectedKeys || []).map(String));
  const seen = new Set();
  for (const value of stages) {
    /** @type {{name?: unknown, category?: unknown, statuses?: unknown}} */
    const st = Object(value);
    if (!value || typeof st.name !== 'string' || !categories.includes(st.category) || !Array.isArray(st.statuses)) return false;
    for (const k of st.statuses) {
      const key = String(k);
      if (seen.has(key)) return false;        // a status in two stages → not a partition
      seen.add(key);
    }
  }
  if (seen.size !== want.size) return false;
  for (const k of want) if (!seen.has(k)) return false;
  return true;
}

/** @param {LiveWorkflow} def @param {string} key @returns {void} */
function persistWorkflowDefinition(def, key) {
  try {
    localStorage.setItem(key, JSON.stringify({
      stages: def.stages,
      commitmentStageIndex: def.commitmentStageIndex,
      doneStageIndex: def.doneStageIndex,
    }));
    // The ONE set-site for the confirmation marker: this function is called ONLY by
    // the two genuine user actions (stage-editor save, "looks right" CTA) — never by
    // a snapshot restore's raw setItem of workflowDefStorageKey — so its presence is
    // a true confirm signal (a snapshot round-trip must not false-confirm).
    localStorage.setItem(state.workflowConfirmedStorageKey, '1');
  } catch (e) { /* storage unavailable/full — the edit applies for this session only */ }
}

// Load the persisted definition for this workflow if one exists and still
// partitions the current detection; otherwise return the freshly-seeded default.
// Boundaries are recomputed from category on load so a hand-edited/old blob stays
// consistent. A persisted definition SUPERSEDES the inferred+override seed.
/** @param {string} key @param {LiveWorkflow} defaultDef @param {readonly string[]|null|undefined} detectedKeys @returns {LiveWorkflow} */
function loadPersistedWorkflowDefinition(key, defaultDef, detectedKeys) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return defaultDef;
    /** @type {unknown} */
    const parsed = JSON.parse(raw);
    if (!validateWorkflowDefinition(parsed, detectedKeys)) return defaultDef;
    return recomputeStageBoundaries(cloneWorkflowDefinition(parsed));
  } catch (e) {
    return defaultDef;
  }
}

/** @param {unknown} settings @returns {{settings: RawSavedSettings, view: DatasetView}} */
function prepareSnapshotSettings(settings) {
  /** @type {RawSavedSettings} */
  const s = Object(settings || {});
  // Native boxing preserves legacy scalar/property reads without asserting a saved schema.
  /** @type {Record<string, unknown>} */
  const dates = Object(s.dateRange);
  // The native constructor accepts any stored input; it produces a Date or throws.
  const SavedDate = /** @type {new(value: unknown) => Date} */ (Date);
  /** @type {ReadonlySet<unknown>} */
  const tabs = tabIds();
  /** @type {DatasetView} */
  const view = {
    completionRule: s.completionRule || state.completionRule,
    abandonedRule: s.abandonedRule || state.abandonedRule,
    throughputPeriod: s.throughputPeriod || state.throughputPeriod,
    // Older snapshots may carry a leadTimeMode field; we ignore it on load (no-op rather than error).
    childSplitExclusion: snapshotChildSplitExclusion(s) ?? state.childSplitExclusion,
    excludeContainers: s.excludeContainers != null ? s.excludeContainers : state.excludeContainers,
    systemLTExcludeUnworked: s.systemLTExcludeUnworked != null ? s.systemLTExcludeUnworked : state.systemLTExcludeUnworked,
    // The saved M/d⇄d/M override, so detectSlashDateOrder reads dates as the snapshot
    // was saved (absent on old snapshots ⇒ null ⇒ follow detection).
    slashDateOverride: (s.slashDateOverride === 'mdy' || s.slashDateOverride === 'dmy') ? s.slashDateOverride : null,
    activeTab: tabs.has(s.activeTab) ? s.activeTab : state.activeTab,
    dateRange: {
      from: dates.from ? new SavedDate(dates.from) : null,
      to: dates.to ? new SavedDate(dates.to) : null,
    },
  };
  // Status overrides from snapshot take precedence over current localStorage
  // overrides. Stash them for normalizeRows to persist under the snapshot's OWN
  // workflow key (computed during the re-parse below) rather than the
  // previously-loaded workflow's key — then the override panel UI matches too.
  if (s.statusCategoriesById || s.statusIdNames) {
    /** @type {Record<string, {category: unknown, name: unknown}>} */
    const overrides = {};
    /** @type {Record<string, unknown>} */
    const categories = Object(s.statusCategoriesById ?? Object.create(null));
    /** @type {Record<string, unknown>} */
    const names = Object(s.statusIdNames ?? Object.create(null));
    Object.keys({ ...categories, ...names }).forEach(id => {
      // A non-text saved name falls back to the status's own name and is never stored.
      overrides[id] = {
        category: categories[id] || '',
        name: typeof names[id] === 'string' ? names[id] : '',
      };
    });
    state.pendingStatusOverrides = overrides;
  }
  // Stash the snapshot's stage definition so normalizeRows persists it under the
  // snapshot's OWN workflow key (computed during the re-parse) and the seed picks
  // it up. Old snapshots have no workflowDefinition → null → default seed runs
  // (the override stash above still restores categories, today's behaviour).
  /** @type {{stages?: unknown}} */
  const workflow = Object(s.workflowDefinition);
  if (s.workflowDefinition && workflow.stages) {
    state.pendingWorkflowDefinition = s.workflowDefinition;
  }
  // Same stash for the GitHub label-to-type mapping: normalizeRows sanitises it and writes it
  // under the restored Project's device key. Old snapshots have none → the device mapping or defaults.
  if (s.githubLabelTypes && typeof s.githubLabelTypes === 'object') {
    state.pendingGithubLabelTypes = s.githubLabelTypes;
  }
  return { settings: s, view };
}

/** @param {RawSavedSettings} settings @returns {void} */
function restoreSnapshotFilters(settings) {
  if (settings.filters) {
    /** @type {Record<string, unknown>} */
    const filters = Object(settings.filters);
    // Keep native iteration and its TypeError for a non-iterable saved selection.
    const SavedSet = /** @type {new(value: unknown) => Set<unknown>} */ (Set);
    Object.entries(filters).forEach(([k, arr]) => {
      if (state.filters[k]) state.filters[k] = new SavedSet(arr);
    });
  }
}

function persistPendingWorkflowSettings() {
  if (state.pendingStatusOverrides) {
    try {
      localStorage.setItem(state.statusOverridesStorageKey, JSON.stringify(state.pendingStatusOverrides));
    } catch (e) { /* storage unavailable — snapshot overrides apply this session only */ }
    state.pendingStatusOverrides = null;
  }
  // Same dance for a restored workflow definition (stage order/names/merges): write
  // it under the snapshot's OWN def key so the seed below picks it up. Old snapshots
  // carry no definition → stays null → the default seed (today's behaviour) runs.
  if (state.pendingWorkflowDefinition) {
    try {
      localStorage.setItem(state.workflowDefStorageKey, JSON.stringify(state.pendingWorkflowDefinition));
    } catch (e) { /* storage unavailable — restored definition applies this session only */ }
    state.pendingWorkflowDefinition = null;
  }
}

/** @param {LiveWorkflow} defaultDef @param {string[]} detectedKeys @param {unknown} preferredDef @returns {void} */
function applyRestoredWorkflow(defaultDef, detectedKeys, preferredDef) {
  state.workflowDefinition = state.githubRepository
    ? deriveDefaultWorkflowDefinition({}, [])
    : (preferredDef && validateWorkflowDefinition(preferredDef, detectedKeys))
      ? preferredDef
      : loadPersistedWorkflowDefinition(state.workflowDefStorageKey, defaultDef, detectedKeys);
  state.statusCategoriesById = deriveStatusCategoriesFromStages(state.workflowDefinition);
  state.stageIndexOf = buildStageIndexOf(state.workflowDefinition);
}

/** @param {DatasetView|null|undefined} view @param {boolean} [fresh] @returns {DatasetView} */
function applyDatasetView(view, fresh) {
  view = { ...view };
  if (fresh && state.childSplitExclusion === 'tasks-by-name') view.childSplitExclusion = 'by-level';
  /** @type {DatasetView} */
  const priorView = {};
  /** @type {Record<string, unknown>} */
  const fields = Object(view);
  Object.keys(view).forEach(k => {
    Object.assign(priorView, { [k]: state[k] });
    Object.assign(state, { [k]: fields[k] });
  });
  if (fresh) state.dateRange = { from: null, to: null };
  return priorView;
}

/** @param {DatasetView} view @returns {void} */
function restoreDatasetView(view) {
  Object.assign(state, view);
}

/** @returns {DatasetSettingsStash} */
function captureDatasetSettings() {
  /** @type {Record<string, string|null>} */
  const stored = {};
  try {
    [state.statusOverridesStorageKey, state.workflowDefStorageKey].forEach(k => { stored[k] = localStorage.getItem(k); });
  } catch (e) { /* storage unavailable: nothing to put back */ }
  return {
    slashDateOverride: state.slashDateOverride,
    dateRange: state.dateRange,
    workflowDefinition: state.workflowDefinition,
    stored,
  };
}

/** @param {DatasetSettingsStash} stash @returns {void} */
function restoreDatasetSettings(stash) {
  state.slashDateOverride = stash.slashDateOverride;
  state.dateRange = stash.dateRange;
  // The stored values go back BEFORE the normalize below, which reads custom status names
  // from them. Storage is touched only when the refused load changed a captured value: a
  // put-back of unchanged values would release them and lose both if the write-back then
  // failed. When one did change, every key is released first: at quota the refused load's
  // values still occupy the space, so a put-back key by key can overflow on the first write
  // and leave the second key holding the refused value. Once both are released the captured
  // values fit in the space they had at capture, and a key that held nothing holds nothing again.
  try {
    const stored = Object.entries(stash.stored);
    if (stored.some(([k, v]) => localStorage.getItem(k) !== v)) {
      stored.forEach(([k]) => localStorage.removeItem(k));
      stored.forEach(([k, v]) => { if (v !== null) localStorage.setItem(k, v); });
    }
  } catch (e) { /* storage unavailable, or filled by another writer since the capture: the definition below still holds for this session */ }
}
