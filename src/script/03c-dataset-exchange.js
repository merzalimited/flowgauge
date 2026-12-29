// Checked source commit, CSV cache and normalization exchange.
/**
 * @typedef {{id: string, name: unknown, count: number, totalDays: number, fromStatusColumn?: boolean,
 *   fromProjectOption?: boolean, fromBoardColumn?: boolean}} DetectedStatus
 * @typedef {{rawRows: RawIssueRow[], columns: string[], liveBoardConfig: unknown,
 *   githubProject: GithubProjectSource|null, githubRepository?: GithubRepositorySource|null, liveActive: boolean,
 *   csvParseErrors: unknown[], currentCsvText: string|null, currentCsvName: string|null,
 *   fresh?: boolean, view?: DatasetView|null, blockedFor?: (row: NormalizedIssue) => unknown,
 *   causeTags?: {key: string|null, tags: Record<string, string[]>, readIssue: ForecastState['causeTagsReadIssue']}}} DatasetCommit
 */


// The dashboard's current Project label flags and fixed default tables.
/** @param {ReadonlyMap<string, string>|null} mapping */
function dashboardGithubLabelConfig(mapping) {
  return githubIssueLabelConfig(state.githubProject, mapping, GITHUB_LABEL_TYPES, LEGACY_GITHUB_LABEL_TYPES);
}

// The one sanitiser for a stored or restored mapping, both untrusted: only a plain object counts,
// and of it only own entries with a non-blank label and a string type (label trimmed and
// lower-cased, type trimmed). Anything else is dropped, never guessed at.
/** @param {unknown} value @returns {Map<string, string>} */
function githubLabelTypesFromValue(value) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!githubIsLabelTypesObject(value)) return map;
  Object.entries(value).forEach(([label, type]) => {
    const key = label.trim().toLowerCase();
    if (key && typeof type === 'string') map.set(key, type.trim());
  });
  return map;
}

// This Project's stored mapping, or an empty one. A value that is not JSON or not an object is
// removed; unreadable storage costs the reader their choices, never the Project load.
/** @param {string} projectId @returns {Map<string, string>} */
function loadGithubLabelTypes(projectId) {
  const key = githubLabelTypesKey(projectId);
  let raw;
  try { raw = localStorage.getItem(key); } catch (e) { return new Map(); }
  if (raw === null) return new Map();
  /** @type {unknown} */
  let value;
  try { value = JSON.parse(raw); } catch (e) { value = null; }
  if (!githubIsLabelTypesObject(value)) {
    try { localStorage.removeItem(key); } catch (e) { /* storage unavailable — nothing to clean */ }
    return new Map();
  }
  return githubLabelTypesFromValue(value);
}

// Best effort: the in-memory mapping already holds the choice, so a failed write only means it
// is not kept on this device. Returns whether the write or removal succeeded.
/** @param {string} projectId @param {ReadonlyMap<string, string>} map */
function persistGithubLabelTypes(projectId, map) {
  const key = githubLabelTypesKey(projectId);
  try {
    if (map.size) localStorage.setItem(key, JSON.stringify(Object.fromEntries(map)));
    else localStorage.removeItem(key);
    return true;
  } catch (e) {
    // Storage unavailable — the mapping applies this session only; the caller decides whether to say so.
    return false;
  }
}
// ============================================================================
// CSV PARSING & NORMALIZATION
// ============================================================================

// Storage keys for the cached dataset. We persist the raw CSV TEXT (not the
// parsed rows) so the parse logic always runs against the source-of-truth — this
// means schema changes in normalizeRows() take effect on the next load without
// any migration code. The text plus filename plus timestamp is enough to fully
// rehydrate.
const CSV_STORAGE_KEYS = {
  text: 'flowDash.cachedCsv.v1',
  name: 'flowDash.cachedCsv.name',
  ts:   'flowDash.cachedCsv.loadedAt',
  dateOrder: 'flowDash.cachedCsv.dateOrder',   // persisted M/d⇄d/M override (absent ⇒ follow detection)
};

// A same-file re-read (setSlashDateOverride) is not a new dataset for the notifications
// tray: stash the reader's advisory expand/dismiss choices here and restore them after
// beginNewDataset clears both sets, so the banner they just acted in stays where they put
// it. A different upload never sets this, so it still resets both sets. Consumed (nulled)
// by the parse callback on every path, like the marker above.
/** @type {{carriedAdvisoryChoices: ReturnType<typeof captureNotifChoices>|null}} */
const datasetExchange = { carriedAdvisoryChoices: null };

// Guard-path plumbing. When a parse / snapshot-restore refuses
// because the new dataset yields zero rows, we must NOT leave the prior dataset's DOM
// stranded over cleared state — the next refresh() (a tab click, a toggle) would then
// repaint zeros / blank charts with no explanation. captureDatasetStash snapshots the
// normalize INPUTS + display context BEFORE the first state write; restoreDatasetStash
// re-derives the prior dataset by re-running the ONE normalizeRows() chokepoint (so
// rows, signatures, override keys, and inference meta all come back consistent — never
// hand-restore derived state) and re-attaches the per-key blocked intervals.
// The stash also carries what that re-derive reads besides the inputs, so the kept dataset
// comes back under its OWN workflow: the workflow definition in force (it can live in memory
// only, after a stage edit whose storage write failed) and the two device-stored values under
// the prior dataset's keys (a refused load with the same status signature has overwritten
// them by the time it fails). The stored values are untrusted strings, copied and never
// parsed here: normalizeRows owns reading them.
// Neither calls refresh(): the refusal paths bail BEFORE renderDashboard, so the prior
// DOM is still intact — this only re-aligns state with that DOM. The header meta line
// (#fileStatus) is part of that intact DOM, so the stash carries no DOM: a source writes it
// only after its commit returns.
function captureDatasetStash() {
  /** @type {Record<string, unknown>} */
  const blockedByKey = {};
  state.rows.forEach(r => { if (r && r.key && r.flow && r.flow.blocked) blockedByKey[r.key] = r.flow.blocked; });
  const settings = captureDatasetSettings();
  return {
    hadRows: state.rows.length > 0,
    rawRows: state.rawRows,
    columns: state.columns,
    liveBoardConfig: state.liveBoardConfig,
    liveActive: state.liveActive,
    githubProject: state.githubProject,
    githubRepository: state.githubRepository,
    githubLabelTypes: state.githubLabelTypes,
    csvParseErrors: state.csvParseErrors,
    currentCsvText: state.currentCsvText,
    currentCsvName: state.currentCsvName,
    blockedByKey,
    causeTags: state.causeTags,
    causeTagsKey: state.causeTagsKey,
    causeTagsReadIssue: state.causeTagsReadIssue,
    ...settings,
  };
}

/** @param {ReturnType<typeof captureDatasetStash>} stash */
function restoreDatasetStash(stash) {
  state.rawRows = stash.rawRows;
  state.columns = stash.columns;
  state.liveBoardConfig = stash.liveBoardConfig;
  state.liveActive = stash.liveActive;
  state.githubProject = stash.githubProject;
  state.githubRepository = stash.githubRepository;
  state.githubLabelTypes = stash.githubLabelTypes;
  restoreDatasetSettings(stash);
  // Before the normalize, which reads whether the dataset is CSV text.
  state.currentCsvText = stash.currentCsvText;
  state.currentCsvName = stash.currentCsvName;
  // Re-derive every normalize-dependent field from the prior inputs through the ONE
  // chokepoint, under the definition that was in force. pendingStatusOverrides /
  // pendingWorkflowDefinition must be null here (commitDataset clears them first); else this
  // normalize persists them onto the prior dataset.
  normalizeRows(stash.workflowDefinition);
  // Blocked intervals are re-attached AFTER normalize on the live path (they can't
  // ride rawRows through normalize), so re-attach them here too.
  state.rows.forEach(r => { if (r && r.key && r.flow) r.flow.blocked = stash.blockedByKey[r.key] || null; });
  state.causeTags = stash.causeTags;
  state.causeTagsKey = stash.causeTagsKey;
  state.causeTagsReadIssue = stash.causeTagsReadIssue;
  state.csvParseErrors = stash.csvParseErrors;
}

// The one way a source replaces the loaded dataset.
// next: { rawRows, columns, liveBoardConfig, githubProject, githubRepository, liveActive, csvParseErrors,
//         currentCsvText, currentCsvName,   source inputs; githubRepository defaults to null
//         fresh,        true for a fresh dataset: the date range is reset, and the sub-task
//                       exclusion leaves a restored Snapshot's `tasks-by-name` for the default
//         view,         state fields in force for this dataset; put back if it is refused
//         blockedFor,   row => blocked intervals, attached after normalizeRows
//         causeTags }   { key, tags, readIssue }, written after beginNewDataset
// Returns { ok: true }, or { ok: false, hadPrior, error } with the previous dataset back whole
// (error is null for a zero-row refusal). Never awaits: an await past a pull's last generation
// check reopens the overwrite race.
// The order is load-bearing:
//   • the stash is taken first, because the fresh reset, `view` and the normalize are all writes
//     and it must see the previous date range, date order, workflow definition and stored
//     settings;
//   • `view` is in force before the normalize, which reads slashDateOverride and abandonedRule;
//   • the date range is reset here and never in beginNewDataset, so a refresh, a restart recovery
//     and a Snapshot restore keep their window;
//   • the inputs are written just before the normalize, never at pull start, so a cancelled or
//     empty pull leaves the showing dataset's board configuration intact;
//   • blocked intervals need row.flow, and attaching them inside the same try makes a crash
//     there a failed load rather than a half-replaced one;
//   • on a refusal the pending slots are cleared and `view` put back BEFORE the restore, whose
//     own normalize would otherwise persist staged overrides onto the kept dataset and re-derive
//     it under the refused settings; applyFilters follows because state.filtered still holds the
//     refused load's rows;
//   • the generation moves on success only, so an in-flight Jira pull cannot commit over this
//     dataset, and never for the live Jira commit, whose own later checks would read the bump as
//     superseded;
//   • cause tags are written after beginNewDataset, which clears them.
/** @param {DatasetCommit} next @returns {{ok: true}|{ok: false, hadPrior: boolean, error: unknown}} */
function commitDataset(next) {
  const prior = captureDatasetStash();
  const priorView = applyDatasetView(next.view, next.fresh);
  state.rawRows = next.rawRows;
  state.columns = next.columns;
  state.liveBoardConfig = next.liveBoardConfig;
  state.githubProject = next.githubProject;
  state.githubRepository = next.githubRepository || null;
  state.liveActive = next.liveActive;
  state.csvParseErrors = next.csvParseErrors;
  state.currentCsvText = next.currentCsvText;
  state.currentCsvName = next.currentCsvName;
  /** @type {unknown} */
  let error = null;
  try {
    normalizeRows();
    const blockedFor = next.blockedFor;
    if (blockedFor) state.rows.forEach(r => { if (r && r.flow) r.flow.blocked = blockedFor(r); });
  } catch (err) { error = err; }
  if (error || state.rows.length === 0) {
    state.pendingStatusOverrides = null;
    state.pendingWorkflowDefinition = null;
    state.pendingGithubLabelTypes = null;
    restoreDatasetView(priorView);
    restoreDatasetStash(prior);
    applyFilters();
    return { ok: false, hadPrior: prior.hadRows, error };
  }
  if (!next.liveActive) { state.loadGeneration++; liveHideReasonDock(); }
  // After the refusal branch: a refused dataset leaves the shown one, and its repository read, running.
  githubStagedReadRetire();
  state.githubLoad.stagedRead = null;
  beginNewDataset();
  if (next.causeTags) {
    state.causeTagsKey = next.causeTags.key;
    state.causeTags = next.causeTags.tags;
    state.causeTagsReadIssue = next.causeTags.readIssue;
  }
  return { ok: true };
}

// Returns true only when its commit landed: Papa parses a string synchronously, so the
// callback has run by the time parse() returns. A caller reads success from this, never from
// state.rows.length, which a refused load leaves at the kept dataset's count.
/** @param {string} text @param {string} fileName @param {boolean} persist @param {{fresh?: boolean, view?: DatasetView|null}} [options] @returns {boolean} */
function parseCSVFromText(text, fileName, persist, { fresh = false, view = null } = {}) {
  let committed = false;
  Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    transformHeader: h => h.replace(/^\uFEFF/, '').trim(),
    complete: (results) => {
      // Consume the upload marker FIRST (whatever happens below): only a genuine
      // user upload that reaches the success path counts as csv_uploaded.
      const wasUpload = state.uploadEventPending;
      state.uploadEventPending = false;
      const carriedChoices = datasetExchange.carriedAdvisoryChoices;
      datasetExchange.carriedAdvisoryChoices = null;
      try {
        // A CSV / snapshot / sample-data load carries no live board config (the API≠CSV
        // boundary: the workflow is inferred), is not "live", so the desktop "Change board /
        // Disconnect" chip hides, and has no GitHub Project, whose exclusion and
        // missing-field disclosures describe THAT Project's items. csvParseErrors is Papa's
        // row-level errors, for the parse-errors advisory (16j). currentCsvText is the CSV
        // actually on screen, regardless of persist, so saveSnapshot captures THIS dataset.
        const outcome = commitDataset({
          rawRows: results.data,
          columns: results.meta.fields || [],
          liveBoardConfig: null,
          githubProject: null,
          liveActive: false,
          csvParseErrors: results.errors || [],
          currentCsvText: text,
          currentCsvName: fileName,
          fresh,
          view,
        });
        if (!outcome.ok) {
          // A snapshot restore that refuses routes through here too, but loadSnapshot
          // owns its messaging. Bail so we don't stack a second, wrong-worded banner.
          if (state.snapshotRestoreInProgress) {
            if (outcome.error) console.error(outcome.error);
            return;
          }
          if (outcome.error) throw outcome.error;
          // No usable rows — a header-only CSV, an empty export, or a non-Jira / non-CSV
          // file. Rendering the dashboard here would show a wall of blank charts and a
          // "0 rows" status with no explanation. Say what's wrong instead: over a working
          // dataset the dashboard the user was looking at stays intact under the error;
          // with none, keep the upload (empty) state.
          if (outcome.hadPrior) {
            showError('No issues found in that file — kept the current dataset. Upload a Jira CSV export with a header row and at least one issue.');
            return;
          }
          showError('No issues found in this file — upload a Jira CSV export with a header row and at least one issue.');
          /** @type {HTMLElement} */ (document.getElementById('fileStatus')).textContent = `No issues found · ${fileName}`;
          return;
        }
        committed = true;
        // Forget which live source was loaded last — a CSV now showing must not be silently
        // replaced by a reload's or restart's live re-pull. Each source's choice stays.
        liveRememberChooser();
        boardSyncClear();
        // Same-file re-read: put the reader's advisory choices back (see datasetExchange.carriedAdvisoryChoices).
        // renderNotifBell's prune still drops any whose condition the re-read cleared.
        if (carriedChoices) restoreNotifChoices(carriedChoices);
        renderDashboard();
        // Parse SUCCEEDED (rows exist, dashboard rendered) — now it's an upload.
        if (wasUpload) trackEvent('csv_uploaded');
        const rawCount = state.rawRows.length;
        setFileStatus(state.inputFormat === 'transitions'
          ? `${state.rows.length} issues · ${rawCount} rows`
          : `${state.rows.length} rows`, fileName);
        if (persist) persistCsv(text, fileName, state.slashDateOverride);
      } catch (e) {
        /** @type {{message?: unknown}} */
        const error = Object(e);
        showError('Failed to process CSV: ' + error.message);
        console.error(e);
      }
    },
    error: (err) => {
      // A Papa-level parse error never reaches the commit, which is what clears the pending
      // cross-dataset fields on a failed load. Left set, a FAILED restore's overrides /
      // workflow definition would leak onto the NEXT file loaded (consumed under that file's
      // key), so clear them here before surfacing.
      state.pendingStatusOverrides = null;
      state.pendingWorkflowDefinition = null;
      state.pendingGithubLabelTypes = null;
      showError('CSV parse error: ' + err.message);
    }
  });
  return committed;
}

// Try to write the raw CSV to localStorage so the dashboard rehydrates on reload.
// Failures (quota exceeded for very large CSVs, private-browsing mode, etc.) are
// silent — the dashboard still works for the current session, the user just won't
// get auto-restore next time. We don't want to spam errors for a nice-to-have.
/** @param {string} text @param {string} fileName @param {'mdy'|'dmy'|null} dateOrder */
function persistCsv(text, fileName, dateOrder) {
  try {
    localStorage.setItem(CSV_STORAGE_KEYS.text, text);
    localStorage.setItem(CSV_STORAGE_KEYS.name, fileName);
    localStorage.setItem(CSV_STORAGE_KEYS.ts, new Date().toISOString());
    // Persist the M/d⇄d/M override beside the CSV so a reload re-parses as the user
    // chose; absent/invalid ⇒ remove it so the next load follows detection.
    if (dateOrder === 'mdy' || dateOrder === 'dmy') localStorage.setItem(CSV_STORAGE_KEYS.dateOrder, dateOrder);
    else localStorage.removeItem(CSV_STORAGE_KEYS.dateOrder);
  } catch (e) {
    /** @type {{message?: unknown}} */
    const error = Object(e);
    console.warn('Could not cache CSV to localStorage (likely quota):', error.message);
  }
}

// Apply the user's explicit M/d⇄d/M choice (from the missing-data-banner toggle) and
// RE-PARSE the current dataset so every metric reflects the corrected reading. CSV-only —
// the live/ISO path has no slash-date ambiguity and currentCsvText is null there, so there's
// nothing to re-parse. detectSlashDateOrder honours the override only for the guessed
// (ambiguous/conflicting) cases, which are exactly the ones the toggle is shown for.
/** @param {unknown} order */
function setSlashDateOverride(order) {
  if (order !== 'mdy' && order !== 'dmy') return;
  if (!state.currentCsvText) return;          // live data: nothing to re-parse
  if (state.slashDateOrder === order) return; // already reading this way — no-op
  // Re-cache (text + dateOrder) ONLY when the showing dataset IS the localStorage-cached
  // upload, so a reload remembers the choice — but toggling on a RESTORED SNAPSHOT or
  // SAMPLE (which deliberately parse with persist=false) must not clobber the last-upload
  // auto-restore cache. The dateOrder is coupled to its CSV text, so we can't persist one
  // without the other; gate on a text match. (The compare runs once, on a user click.)
  let isCachedUpload = false;
  try { isCachedUpload = localStorage.getItem(CSV_STORAGE_KEYS.text) === state.currentCsvText; } catch (e) { /* ignore */ }
  datasetExchange.carriedAdvisoryChoices = captureNotifChoices();
  parseCSVFromText(state.currentCsvText, state.currentCsvName || 'dataset.csv', /* persist */ isCachedUpload, { view: { slashDateOverride: order } });
}

function clearCachedCsv() {
  try {
    Object.values(CSV_STORAGE_KEYS).forEach(k => localStorage.removeItem(k));
  } catch (e) { /* ignore */ }
}

// Read cached dataset metadata for the empty-state reload prompt. Returns null
// if nothing is cached. We don't return the actual text here — that's only
// loaded when the user clicks Reload, to avoid pinning a multi-MB string in
// memory before it's wanted.
function getCachedCsvMeta() {
  try {
    const name = localStorage.getItem(CSV_STORAGE_KEYS.name);
    const ts = localStorage.getItem(CSV_STORAGE_KEYS.ts);
    if (!name || !ts) return null;
    const text = localStorage.getItem(CSV_STORAGE_KEYS.text);
    if (!text) return null;
    return { name, loadedAt: new Date(ts), sizeKb: Math.round(text.length / 1024) };
  } catch (e) { return null; }
}

function loadCachedCsv() {
  try {
    const text = localStorage.getItem(CSV_STORAGE_KEYS.text);
    const name = localStorage.getItem(CSV_STORAGE_KEYS.name) || 'cached.csv';
    if (!text) return false;
    // Restore the persisted M/d⇄d/M override so the reload re-parses as the user chose
    // (in force BEFORE the normalize — detectSlashDateOrder reads it during normalizeRows).
    const cachedOrder = localStorage.getItem(CSV_STORAGE_KEYS.dateOrder);
    parseCSVFromText(text, name, /* persist */ false, { view: { slashDateOverride: (cachedOrder === 'mdy' || cachedOrder === 'dmy') ? cachedOrder : null } });
    return true;
  } catch (e) { return false; }
}

// Resolve order before normalizeRows parses any dates; these fields also drive the advisory.
/** @param {readonly RawIssueRow[]} rawRows */
function detectSlashDateOrder(rawRows) {
  const result = calculateSlashDateOrder(rawRows, state.slashDateOverride);
  state.slashDateDetection = result.detection;
  state.slashDateOrder = result.order;
}

// --- Per-workflow scoping of status-category overrides ---------------------
// Overrides are namespaced by a signature of the dataset's detected status set, not kept
// under ONE global localStorage key. Within a single Jira instance a global key would be
// correct — numeric status IDs are instance-global, so categorising "10001 -> wait" once
// should apply to every project. But across DIFFERENT Jira instances the same numeric id
// can mean a different status, so a global store would bleed stale categories onto an
// unrelated export. Re-exporting the SAME board reuses the key (categories
// persist) while a DIFFERENT workflow starts from auto-detected (no bleed).
const STATUS_OVERRIDES_KEY_BASE = 'flowDash.statusCategoryOverrides.v1';
const STATUS_OVERRIDES_SCOPED_FLAG = 'flowDash.statusCategoryOverrides.scopedMigrated.v1';
// The stage editor persists the FULL ordered workflow definition (stage order,
// names, merges, per-stage category) — data the flat override blob can't carry.
// Same per-workflow signature-scoping as the override store (…::<sig>), so it
// reloads for the same board and starts fresh for a different one. When a
// persisted definition exists it SUPERSEDES the inferred+override seed; absent,
// the override blob still seeds categories (the legacy/first-load path).
const WORKFLOW_DEF_KEY_BASE = 'flowDash.workflowDefinition.v1';
const WORKFLOW_CONFIRMED_KEY_BASE = 'flowDash.workflowConfirmed.v1';

// 32-bit FNV-1a. Small/fast/deterministic — only used to keep the storage key
// short, not security-sensitive (and no Date/Math.random, so it's replay-safe).
/** @param {string} str */
function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(36);
}

// Signature of the current dataset's workflow: the sorted set of detected
// (status id + detected name) pairs. The NAME is what distinguishes two Jira
// instances whose numeric ids happen to collide — that's the bleed we prevent.
// Uses the DETECTED name (s.name), never a custom override name, so renaming a
// status in the panel doesn't change the signature and orphan its own override.
// Returns '' when nothing is detected (no override panel exists in that case).
//
// The U+0001 (between id and name) and U+0002 (between entries) delimiters below are
// LOAD-BEARING, not decoration: without them the serialization isn't injective and
// distinct workflows collide onto one override key — e.g. {id:'1',name:'2Foo'} and
// {id:'12',name:'Foo'} both flatten to "12Foo". They're written as \u escapes on
// purpose: as raw control bytes they're invisible in editors and review tools (which
// is exactly how a code review once mis-read this as "no delimiter"). Guarded by
// scripts/lib/status-signature-injective.test.mjs — don't drop them.
/** @param {readonly Pick<DetectedStatus, 'id'|'name'>[]|null|undefined} detected */
function computeStatusSignature(detected) {
  if (!detected || detected.length === 0) return '';
  const basis = detected
    .map(s => `${s.id}\u0001${s.name || ''}`)
    .sort()
    .join('\u0002');
  return hashString(basis);
}

// One-shot: move any pre-scoping global override blob onto the FIRST workflow
// loaded after upgrade, then delete the global key so it can't bleed into other
// workflows. Idempotent via the flag. Assumes the first post-upgrade load is the
// board those overrides were made for — true for the default cached-CSV reload.
// If the first load is instead a different board, the migrated ids simply won't
// match its statuses and stay inert (and the panel's Reset clears them).
/** @param {string} scopedKey */
function migrateLegacyStatusOverridesOnce(scopedKey) {
  try {
    if (localStorage.getItem(STATUS_OVERRIDES_SCOPED_FLAG) === '1') return;
    const legacy = localStorage.getItem(STATUS_OVERRIDES_KEY_BASE);
    if (legacy && !localStorage.getItem(scopedKey)) localStorage.setItem(scopedKey, legacy);
    if (legacy) localStorage.removeItem(STATUS_OVERRIDES_KEY_BASE);
    localStorage.setItem(STATUS_OVERRIDES_SCOPED_FLAG, '1');
  } catch (e) { /* storage unavailable — overrides stay session-only, non-fatal */ }
}

// Detect which input shape the uploaded CSV is. The "Jira Cloud for Sheets"
// Status-Transition export (`docs/SPEC-jira-data-capture.md` §3; ingest seam in
// `docs/ARCHITECTURE.md`) is LONG format —
// one row per status change — identified by its three required sub-field
// columns. Everything else is treated as the legacy one-row-per-issue snapshot
// (vanilla "all fields" export, with or without [CHART] Time in Status).
// Single chokepoint: both fresh uploads and cached rehydration pass through
// normalizeRows(), so detecting here covers both.
const TRANSITION_REQUIRED_COLS = ['Status Transition.from', 'Status Transition.to', 'Status Transition.date'];
function detectInputFormat() {
  const cols = state.columns || [];
  return TRANSITION_REQUIRED_COLS.every(c => cols.includes(c)) ? 'transitions' : 'snapshot';
}

// Project the dashboard's current import settings into the checked data-only boundary.
function dashboardIssueImportContext() {
  return {
    inputFormat: state.inputFormat,
    slashDateOrder: state.slashDateOrder,
    github: dashboardGithubLabelConfig(state.githubLabelTypes ? state.githubLabelTypes.map : null),
  };
}

function buildTransitionRows() {
  state.rows = mapImportedIssueRows(state.rawRows, { ...dashboardIssueImportContext(), inputFormat: 'transitions' });
}

// `preferredDef`: an in-memory workflow definition to adopt instead of reading the
// persisted blob back from storage at the def-load below. Three callers pass one:
// commitWorkflowEdit's transitions re-bake, so a category edit propagates even when
// persistWorkflowDefinition silently failed (Safari private mode / quota full) — the storage
// round-trip would otherwise reload the stale def and clobber the edit (leaving row.flow baked
// from the old categories); githubApplyLabelTypes, which re-derives under the definition in
// force; and restoreDatasetStash, so a refused load's rollback re-derives the kept dataset
// under the definition it had.
// Repository reads derive empty stages and leave stored workflows untouched.
// Other sources without a preferred definition read persisted workflow settings.
/** @param {LiveWorkflow|null} [preferredDef] @returns {void} */
function normalizeRows(preferredDef = null) {
  // The GitHub label-to-type mapping in force, resolved before any row is mapped. The in-memory
  // one is authoritative for the Project it belongs to; the pending slot (a snapshot restore) is
  // adopted and written under the Project's key, or discarded, on every path.
  if (!state.githubProject) {
    state.githubLabelTypes = null;
  } else if (state.pendingGithubLabelTypes) {
    const projectId = state.githubProject.id;
    state.githubLabelTypes = { projectId, map: githubLabelTypesFromValue(state.pendingGithubLabelTypes) };
    persistGithubLabelTypes(projectId, state.githubLabelTypes.map);
  } else if (!state.githubLabelTypes || state.githubLabelTypes.projectId !== state.githubProject.id) {
    const projectId = state.githubProject.id;
    state.githubLabelTypes = { projectId, map: loadGithubLabelTypes(projectId) };
  }
  state.pendingGithubLabelTypes = null;
  // Long-format transition export takes a different build path (group by issue)
  // but shares all the downstream detection/categorisation/scoping below.
  state.inputFormat = detectInputFormat();
  // Resolve M/d vs d/M for any numeric-slash dates BEFORE parsing them (both build
  // paths below call parseJiraDate, which reads state.slashDateOrder).
  detectSlashDateOrder(state.rawRows);
  if (state.inputFormat === 'transitions') {
    buildTransitionRows();
  } else {
    state.rows = mapImportedIssueRows(state.rawRows, dashboardIssueImportContext());
  } // end snapshot-format row build (transition format built above via buildTransitionRows)
  // CSV text only: a live pull and a frozen live Snapshot carry none, so their rows are never read this way.
  state.keylessRows = state.inputFormat === 'transitions' && state.currentCsvText != null
    ? mapKeylessTransitionRows(state.rawRows, dashboardIssueImportContext())
    : [];

  const { inferred, usedNameKeyedDetection } = detectAndInferStatusCategories();
  if (state.githubRepository) {
    // Repository state is not a board column, and stored stages cannot supply missing history.
    state.statusOverridesStorageKey = STATUS_OVERRIDES_KEY_BASE;
    state.workflowDefStorageKey = WORKFLOW_DEF_KEY_BASE;
    state.workflowConfirmedStorageKey = WORKFLOW_CONFIRMED_KEY_BASE;
    state.pendingStatusOverrides = null;
    state.pendingWorkflowDefinition = null;
    seedWorkflowDefinition(inferred, {}, usedNameKeyedDetection, null);
  } else {
    const overrideCategories = scopeAndLoadWorkflowStorage();
    seedWorkflowDefinition(inferred, overrideCategories, usedNameKeyedDetection, preferredDef);
  }
  computeTransitionFlow();
}

function detectAndInferStatusCategories() {
  // Detect status IDs across the dataset for auto-config and UI
  // (shared by both formats — transition rows have empty timeInStatus, so the
  // TiS aggregation below is a no-op for them and detection falls through to the
  // Status-column path, which we augment with transition from/to status names.)
  /** @type {Map<string, {totalMs: number, count: number, validCount: number}>} */
  const statusIdAgg = new Map();
  state.rows.forEach(r => {
    const totalLongerThanItem = isStoredTimeInStatusTotalLongerThanItem(r);
    Object.entries(r.timeInStatus).forEach(([id, ms]) => {
      if (!statusIdAgg.has(id)) statusIdAgg.set(id, { totalMs: 0, count: 0, validCount: 0 });
      const cur = /** @type {{totalMs: number, count: number, validCount: number}} */ (statusIdAgg.get(id));
      // A value that is not a real duration (timeInStatusValueDefect) must not pick the inferred backlog
      // or the status order, and a status with no accepted duration at all is not a backlog candidate.
      // An item whose times together are longer than it has existed gives none of them to a total: at
      // least one is not a real duration and nothing says which.
      if (!timeInStatusValueDefect(r, ms, totalLongerThanItem)) {
        cur.totalMs += ms;
        cur.validCount++;
      }
      cur.count++;
    });
  });
  // Infer status ID → name mapping — minimal trust version.
  //
  // The [CHART] Time in Status field records COMPLETED visits only: time spent in a
  // status that the ticket has since left. It does NOT record time in the current
  // status. This means naive correlations like "ID X appears in 100% of tickets whose
  // current status is Y, therefore ID X = Y" are INVERTED: an ID in the TiS field of
  // row X means X used to be in that status, then left. An ID being present in 100%
  // of tickets with current status Y means every ticket passes through it on the way
  // to Y — which usually identifies it as the universal starting state (backlog /
  // To Do), not as Y itself.
  //
  // A previous version of this code used the naive correlation and confidently
  // assigned wrong names. The honest answer is: we can only reliably name
  // Jira's system-default status IDs (stable across Cloud and Server — see
  // JIRA_SYSTEM_DEFAULT_STATUSES). For non-default IDs, the user assigns via
  // the override UI. The UI shows the bare numeric ID for unnamed IDs along with their
  // time in status totals, which is actually useful signal: the ID with the largest
  // total time in status is very likely the backlog queue, and the user can make that
  // call.
  // Null-prototype: the keys are status NAMES on the name-keyed path (below), and a status
  // genuinely named '__proto__' would otherwise be unwritable (the inherited setter swallows
  // the string) AND read back as Object.prototype, so every `names[id].trim()` reader would
  // throw. The hasOwnProperty guards at the write sites can't close that half.
  /** @type {Record<string, unknown>} */
  const idNames = Object.create(null);
  Object.entries(JIRA_SYSTEM_DEFAULT_STATUSES).forEach(([id, def]) => {
    if (statusIdAgg.has(id)) idNames[id] = def.name;
  });

  // Backlog fingerprint inference — single-target, high-confidence only.
  //
  // A backlog / To Do queue has a unique signature in the [CHART] Time in Status data:
  // (1) Every completed ticket passes through it, so its ID appears in ~every row whose
  //     full journey we can observe, and (2) tickets spend more time in it than anywhere
  //     else, so it has the largest total time in status across the dataset. No other column
  //     type satisfies both conditions — In Progress can have high appearance but rarely
  //     dominant time in status; Done/Abandoned rarely appear in TiS at all (they're terminal,
  //     rarely left); Review fails on both.
  //
  // Denominator is rows that are both completed (row.resolved set) and have TiS data.
  // "Completed" ensures we only score against finished journeys whose full path we can
  // observe — WIP tickets are excluded because they haven't necessarily passed through
  // everything yet.
  //
  // Single-target only. We do NOT attempt to infer Active, Done, or Abandoned from
  // other fingerprints — a previous broad-inference attempt assigned confidently-wrong
  // names and was reverted. Every ID that doesn't match this specific fingerprint
  // keeps its numeric ID as its label and defaults to 'active'.
  //
  // Name assignment is gated on idNames[id] being empty, so ID 3's hardcoded
  // "In Progress" always wins if it happens to fingerprint-match.
  // "Completed journey" = currently in a Done-category status AND has a completion date
  // under the ONE completion rule (getCompletionDate = resolved || statusCategoryChanged)
  // AND carries [CHART] TiS. Gating on getCompletionDate, not raw r.resolved, stops an
  // SCC-only completion (blank Resolved — common on many boards) being dropped, which would
  // leave the dominant backlog status un-inferred and its To-Do time un-subtracted from
  // Cycle Time. The Done-category gate keeps a WIP row (which also carries an SCC) out.
  /** @param {NormalizedIssue} r */
  const isCompletedJourney = r =>
    mapJiraStatusCategory(r.statusCategory) === 'done' &&
    getCompletionDate(r) != null &&
    r.timeInStatus && Object.keys(r.timeInStatus).length > 0;
  const completedWithTis = state.rows.filter(isCompletedJourney).length;
  if (completedWithTis > 0 && statusIdAgg.size > 0) {
    let maxTimeInStatusId = null;
    let maxTimeInStatusMs = -1;
    for (const [id, d] of statusIdAgg.entries()) {
      if (d.validCount > 0 && d.totalMs > maxTimeInStatusMs) {
        maxTimeInStatusMs = d.totalMs;
        maxTimeInStatusId = id;
      }
    }
    if (maxTimeInStatusId != null) {
      // Count how many completed-with-TiS rows contain this ID in their TiS field
      let appearances = 0;
      state.rows.forEach(r => {
        if (!isCompletedJourney(r)) return;
        if (r.timeInStatus[maxTimeInStatusId] != null) appearances++;
      });
      const appearanceRate = appearances / completedWithTis;
      if (appearanceRate >= 0.95 && !idNames[maxTimeInStatusId]) {
        idNames[maxTimeInStatusId] = 'To Do (inferred)';
      }
    }
  }

  state.statusIdNames = idNames;

  // TiS path: id is the numeric status id, totalDays from [CHART] time in status. These
  // entries carry NO fromStatusColumn flag — the override panel uses its absence vs
  // presence (set on the fallback path below) as the discriminator (renderStatusOverridePanel).
  state.detectedStatusIds = [...statusIdAgg.entries()]
    .map(([id, d]) => ({ id, totalDays: d.totalMs / MS_PER_DAY, count: d.count, name: idNames[id] || '' }))
    .sort((a, b) => b.totalDays - a.totalDays);

  // Fallback: when no [CHART] Time in Status data is present, populate detection
  // from the Status + Status Category columns. Spec §"Status workflow detection":
  // both columns exist in every vanilla Jira CSV, so the Workflow Status Categories
  // panel can render even when the optional installed-app TiS field is absent. Each unique
  // current Status becomes a panel entry,
  // keyed by its name, with category pre-filled from Jira's own Status Category.
  // Time in status totals are not available without TiS; the panel renders without them.
  /** @type {Record<string, unknown>} */
  const statusCategoryFromJira = {};
  // Parallel to statusCategoryFromJira: the FULL resolver result per status (confidence +
  // flag), so the inference loop below can record provenance for the review card.
  /** @type {Record<string, unknown>} */
  const statusFromJiraMeta = {};
  // Name-keyed detection ran when the [CHART] TiS path produced no ids — i.e. a no-TiS
  // snapshot or a transition import (both key categories by status NAME). A TiS snapshot
  // keeps numeric-id keys. effectiveStatusCategory's snapshot branch reads this to
  // know row.status (a name) can resolve in the category map; it's false for TiS snapshots.
  const usedNameKeyedDetection = state.detectedStatusIds.length === 0;
  if (usedNameKeyedDetection) {
    /** @type {Map<string, {count: number, jiraCategory: string}>} */
    const statusNameAgg = new Map();
    /** @param {string} name @param {string} jiraCategory @param {boolean} isCurrent */
    const seenStatus = (name, jiraCategory, isCurrent) => {
      if (!name) return;
      if (!statusNameAgg.has(name)) statusNameAgg.set(name, { count: 0, jiraCategory: jiraCategory || '' });
      const cur = /** @type {{count: number, jiraCategory: string}} */ (statusNameAgg.get(name));
      if (isCurrent) cur.count++;
      if (!cur.jiraCategory && jiraCategory) cur.jiraCategory = jiraCategory;
    };
    state.rows.forEach(r => {
      // Current status carries Jira's own Status Category (best categorisation signal).
      seenStatus(r.status, r.statusCategory, true);
      // Transition format: also surface every intermediate from/to status so the
      // whole workflow appears in the override panel and gets a category — even
      // statuses no issue currently sits in (e.g. "ready 4 review", "Done Dev").
      // These carry no per-status Jira category, so they categorise by name pattern.
      (r.transitions || []).forEach(t => { seenStatus(t.from, '', false); seenStatus(t.to, '', false); });
    });
    // GITHUB PROJECT path ONLY. A Project's Status options belong to the DATASET, not
    // to a row — the opposite of the row-owned identity resolvers in 05-filtering.js — so an
    // option NO card currently sits in exists on the board the user can see and would
    // otherwise appear in no row and silently vanish from the workflow editor. Seeded like a
    // transition status (count 0, no Jira category), so it infers from its name at ordinary
    // confidence: a Project's options are NOT the board ground truth state.liveBoardConfig /
    // deriveBoardWorkflowDefinition assert, and routing them there would stamp the workflow
    // confirmed off a guess. Trimmed to match the row side (githubProjectToSnapshot), so a
    // padded option name and its own cards land on ONE detected status, not two.
    // state.githubProject is null on every other source → inert there.
    const projectOptionNames = new Set((state.githubProject?.statusOptions || []).map(o => o.name.trim()));
    projectOptionNames.forEach(name => seenStatus(name, '', false));
    state.detectedStatusIds = [...statusNameAgg.entries()]
      .map(([name, d]) => ({
        id: name,
        name,
        count: d.count,
        totalDays: 0,
        // fromStatusColumn marks a status-column (no-TiS) detection entry. It is the
        // discriminator the override panel branches on (renderStatusOverridePanel) to
        // show "no time in status data" vs a TiS-derived time in status line.
        fromStatusColumn: true,
        // fromProjectOption marks a status the Project defines as a Status option RIGHT NOW.
        // At count 0 that is a live, empty column, not the retired status the editor's
        // zero-count route otherwise assumes — deliberately NOT fromBoardColumn, which means
        // "pre-categorised board ground truth" to the badge, nudge and helpers, and would
        // present these name-inferred guesses as confirmed.
        ...(projectOptionNames.has(name) ? { fromProjectOption: true } : {}),
      }))
      .sort((a, b) => b.count - a.count);
    statusNameAgg.forEach((d, name) => {
      const _inf = inferCategoryForStatus(d.jiraCategory, name, null);
      statusCategoryFromJira[name] = _inf.category;
      statusFromJiraMeta[name] = _inf;
      // hasOwnProperty guard (mirrors the promotion own-key guard) — a status named 'toString'
      // would otherwise read the inherited Object.prototype function as truthy and never
      // get its own name seeded, later rendering as native-code text in the stage editor.
      if (!Object.prototype.hasOwnProperty.call(state.statusIdNames, name)) state.statusIdNames[name] = name;
    });
  }

  // LIVE board path ONLY (state.liveBoardConfig set by the live pull). The API knows
  // the TRUE board, so fold its statuses — INCLUDING columns with no current issues
  // or transitions — into detection. This makes the empty-column statuses (a) get a
  // category, (b) enter the signature below (so the live board scopes its OWN workflow
  // key — different from a CSV export of the same board, deliberately), and (c) be part
  // of the partition the seeded definition must cover (validateWorkflowDefinition's
  // exact-partition contract). Empty-column entries carry fromBoardColumn:true so the
  // editor shows them as real empty columns and the nudge/badge don't fire on zero-data
  // statuses. The "Ready for Review guessed To-Do" fix lives in the SEED (injection B):
  // deriveBoardWorkflowDefinition reads board categories from statusMeta directly. The
  // statusCategoryFromJira overwrite below is for the INFERENCE FALLBACK only — if the
  // board def can't partition, the fallback seed still gets board categories (not name
  // guesses) for board statuses. CSV / snapshot never set liveBoardConfig → inert there.
  if (state.liveBoardConfig) {
    const byId = new Map(state.detectedStatusIds.map(s => [String(s.id), s]));
    /** @type {{statusMeta?: unknown}} */
    const board = Object(state.liveBoardConfig);
    /** @type {Record<string, unknown>} */
    const boardMeta = Object(board.statusMeta || {});
    Object.keys(boardMeta).forEach(name => {
      const existing = byId.get(name);
      if (existing) {
        // Already detected from issue data OR history — INCLUDING a column that's empty
        // now but whose status issues only PASSED THROUGH (count 0, seen in transitions).
        // It's still a real board column, so mark it: the editor must show it as an empty
        // column, not bucket it under "retired" (the whole point — show the TRUE board).
        existing.fromBoardColumn = true;
      } else {
        const entry = { id: name, name, count: 0, totalDays: 0, fromStatusColumn: true, fromBoardColumn: true };
        state.detectedStatusIds.push(entry);
        byId.set(name, entry);
      }
      // hasOwnProperty guard (mirrors the promotion own-key guard) — see the name-keyed detection
      // site above for the toString/prototype-poison hazard this closes.
      if (!Object.prototype.hasOwnProperty.call(state.statusIdNames, name)) state.statusIdNames[name] = name;
      statusCategoryFromJira[name] = boardMeta[name];   // board category seeds the inference fallback
      // Live board categories are Jira ground truth, never a guess → high, no flag.
      statusFromJiraMeta[name] = { category: boardMeta[name], confidence: 'high', source: 'board', flag: false };
    });
  }

  // Category inference — defaults everything to 'active' except the fingerprint-matched
  // backlog ID (if any), which is promoted to 'todo'.
  //
  // Rationale for the conservative default: 'active' does NOT cause time in status to be
  // subtracted from System Lead Time. A wrong 'todo' guess would silently corrupt
  // the number; a wrong 'active' guess leaves it as Customer Lead Time until the
  // user assigns a To Do category, which is visible and fixable.
  //
  // Rationale for promoting the fingerprint match: the fingerprint has near-zero
  // false-positive risk (no other column type can hit both thresholds), and the
  // failure mode if it IS wrong is loud rather than silent — a mis-assigned
  // largest-time-in-status status would produce dramatically wrong System LT that's
  // immediately visible in the dashboard, and the user can correct it in one
  // click via the override panel. Name-without-category would be maximally
  // confusing: if we're confident enough to name it, we're confident enough
  // to categorise it.
  //
  // The category decision is keyed off the assigned name rather than a transient
  // flag, which keeps name and category tightly coupled: if the name logic
  // changes, the category follows automatically.
  // inferMeta runs alongside inferred: per-status {category, confidence, source, flag}
  // describing HOW the category was reached, so the onboarding review card can show the
  // composition + how many guesses are "worth a glance" (flag=true). Categories are
  // byte-identical to before — this only records provenance. Keyed like statusCategoriesById.
  /** @type {Record<string, unknown>} */
  const inferred = {};
  /** @type {Record<string, unknown>} */
  const inferMeta = {};
  state.detectedStatusIds.forEach(s => {
    if (statusCategoryFromJira[s.id]) {
      // Status-column entries: use Jira's own Status Category as the inferred default.
      inferred[s.id] = statusCategoryFromJira[s.id];
      // Name-keyed / live paths recorded their real resolver result; default to high/column.
      inferMeta[s.id] = statusFromJiraMeta[s.id]
        || { category: inferred[s.id], confidence: 'high', source: 'column', flag: false };
    } else if (JIRA_SYSTEM_DEFAULT_STATUSES[s.id]) {
      // Jira system-default ID with a known category — seed the standard mapping
      // so vanilla workflows categorise with zero user input (e.g. ID 1 = Open = todo,
      // which would otherwise default to 'active' and silently zero out Cycle Time).
      inferred[s.id] = JIRA_SYSTEM_DEFAULT_STATUSES[s.id].category;
      inferMeta[s.id] = { category: inferred[s.id], confidence: 'medium', source: 'id', flag: false };
    } else if (idNames[s.id] === 'To Do (inferred)') {
      inferred[s.id] = 'todo';
      inferMeta[s.id] = { category: 'todo', confidence: 'low', source: 'name', flag: false };
    } else {
      // No signal at all (a custom TiS id with no name in the CSV) → kept active (loud
      // over-report, never a silent todo), flagged so the review card surfaces it.
      inferred[s.id] = 'active';
      inferMeta[s.id] = { category: 'active', confidence: 'none', source: 'degrade', flag: true };
    }
  });
  state.statusInferenceMeta = inferMeta;
  return { inferred, usedNameKeyedDetection };
}

function scopeAndLoadWorkflowStorage() {
  // Scope the override store to THIS workflow before reading it. Every override
  // read/write site goes through state.statusOverridesStorageKey, so repointing
  // it here (computed from the detected status set, which is fully built above
  // and still carries DETECTED names — the custom-name fold-in is just below) is
  // all it takes. Empty signature (no statuses) falls back to the base key.
  const statusSig = computeStatusSignature(state.detectedStatusIds);
  if (statusSig) {
    const scopedKey = `${STATUS_OVERRIDES_KEY_BASE}::${statusSig}`;
    migrateLegacyStatusOverridesOnce(scopedKey);
    state.statusOverridesStorageKey = scopedKey;
    state.workflowDefStorageKey = `${WORKFLOW_DEF_KEY_BASE}::${statusSig}`;
    state.workflowConfirmedStorageKey = `${WORKFLOW_CONFIRMED_KEY_BASE}::${statusSig}`;
  } else {
    state.statusOverridesStorageKey = STATUS_OVERRIDES_KEY_BASE;
    state.workflowDefStorageKey = WORKFLOW_DEF_KEY_BASE;
    state.workflowConfirmedStorageKey = WORKFLOW_CONFIRMED_KEY_BASE;
  }
  // A snapshot restore stashes its overrides for us to write under the CORRECT
  // (just-computed) workflow key, then read back in this same pass. Doing it here
  // — not before the re-parse — is what keeps snapshot overrides off whatever
  // workflow happened to be loaded before.
  persistPendingWorkflowSettings();

  // Apply user's persisted overrides on top of inferred defaults.
  //
  // Storage schema (v9_5+): { [id]: { category, name } }. Legacy schema (v9_4 and
  // earlier) was { [id]: 'category' } — a plain string value. We accept both shapes
  // on read for backward compatibility. Legacy entries migrate to the new shape on
  // next write. User-supplied custom names override inferred names in statusIdNames.
  /** @type {unknown} */
  let overridesRaw = {};
  try {
    const raw = localStorage.getItem(state.statusOverridesStorageKey);
    if (raw) overridesRaw = /** @type {unknown} */ (JSON.parse(raw)) || {};
  } catch (e) {
    // Two cases: storage access denied (Safari private mode, locked-down
    // origins) — nothing to recover; or the stored JSON is corrupt. In the
    // latter case, clear the bad entry so we stop spamming the warn on every
    // CSV reload, and tell the user once that overrides were reset.
    console.warn('Could not load status-category overrides:', e);
    try { localStorage.removeItem(state.statusOverridesStorageKey); } catch (_) {}
  }
  /** @type {Record<string, unknown>} */
  const overrideCategories = {};
  /** @type {Record<string, unknown>} */
  const storedOverrides = Object(overridesRaw);
  Object.entries(storedOverrides).forEach(([id, val]) => {
    if (typeof val === 'string') {
      // Legacy shape
      overrideCategories[id] = val;
    } else if (val && typeof val === 'object') {
      /** @type {Record<string, unknown>} */
      const entry = Object(val);
      if (entry.category) overrideCategories[id] = entry.category;
      if (typeof entry.name === 'string' && entry.name) state.statusIdNames[id] = entry.name;
    }
  });
  return overrideCategories;
}
