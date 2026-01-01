// Checked persisted-data exchange. Store reads stay unknown until runtime preparation.
/**
 * @typedef {{rawRows: RawIssueRow[], columns: string[], githubProject: GithubProjectSource|null,
 *   githubRepository?: GithubRepositorySource, liveBoardConfig: unknown, blockedByKey: Record<string, unknown>,
 *   causeTags: Record<string, string[]>, causeTagsKey: string|null}} CapturedLivePayload
 * @typedef {{id: string, ts: string, settings: SavedSettings} &
 *   ({csv: string, live?: never}|{live: CapturedLivePayload, csv?: never})} CapturedSnapshotBlob
 * @typedef {{rawRows: RawIssueRow[], columns: string[], liveBoardConfig: unknown,
 *   blockedByKey: Record<string, unknown>, causeTags: {tags: Record<string, string[]>, dropped: number}, causeTagsKey: string|null} &
 *   ({kind: 'jira', githubProject: null, githubRepository: null}|
 *    {kind: 'project', githubProject: GithubProjectSource, githubRepository: null}|
 *    {kind: 'repository', githubProject: null, githubRepository: GithubRepositorySource})} PreparedLivePayload
 */


// ── Cause tags ─────────────────────────────────────────────────────
// A tag is a short phrase the team types on ONE blocked episode in the Risk tab drill-in;
// the vocabulary is simply the tags in use. Tags never leave the device and are never
// written to Jira. Keyed by the dataset (liveDatasetKey: site + board or project, what a
// Refresh or reload replays) and, inside the record, by blockedEpisodeId.
const CAUSE_TAG_MAX_LENGTH = 60;
const CAUSE_TAG_RESERVED = [NO_CAUSE_KEY, DEPENDENCY_KEY];
// The one normalisation for a typed or stored tag: trimmed, inner whitespace collapsed,
// capped, never a reserved cluster key. Null means "not a tag" (empty, non-string, reserved).
/** @param {unknown} raw @returns {string|null} */
function normalizeCauseTag(raw) {
  if (typeof raw !== 'string') return null;
  const tag = raw.replace(/\s+/g, ' ').trim().slice(0, CAUSE_TAG_MAX_LENGTH).trim();
  if (!tag || CAUSE_TAG_RESERVED.includes(tag)) return null;
  return tag;
}
// A stored record is untrusted input: keep only keys shaped `<key>@<digits>` whose value is
// an array, keep the tags that normalise (deduplicated), and count everything dropped so the
// card can disclose it instead of the tags silently vanishing.
const CAUSE_TAG_EPISODE_ID = /^.+@\d+$/;
/** @param {unknown} raw @returns {{tags: Record<string, string[]>, dropped: number}} */
function sanitizeCauseTags(raw) {
  /** @type {Record<string, string[]>} */
  const tags = {};
  let dropped = 0;
  if (!raw || typeof raw !== 'object') return { tags, dropped: raw == null ? 0 : 1 };
  Object.entries(raw).forEach(([id, list]) => {
    if (!CAUSE_TAG_EPISODE_ID.test(id) || !Array.isArray(list)) { dropped++; return; }
    /** @type {string[]} */
    const kept = [];
    list.forEach(v => {
      const tag = normalizeCauseTag(v);
      if (tag == null) { dropped++; return; }
      if (!kept.includes(tag)) kept.push(tag);
    });
    if (kept.length) tags[id] = kept;
  });
  return { tags, dropped };
}

// Generate a non-cryptographic id — Date.now + random suffix is sufficient
// for collision avoidance within one user's local snapshots.
function newSnapshotId() {
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Capture a LIVE-pulled dataset as a persistable blob. Live data has NO CSV text
// (the live pull sets state.currentCsvText = null) so we persist the normalize
// INPUTS as JSON — rawRows (the reshaped transition rows) + the board config —
// and let loadSnapshot re-derive the dataset through the shared normalizeRows
// chokepoint, the same way restoreDatasetStash re-derives the kept dataset after a
// refused load. A CSV round-trip would silently DROP blocked-time:
// row.flow.blocked is reconstructed from the Flagged changelog AFTER normalize,
// so it isn't carried in the rows — we persist the per-key intervals separately
// and re-attach them on restore.
/** @returns {CapturedLivePayload} */
function captureLiveSnapshotPayload() {
  /** @type {Record<string, unknown>} */
  const blockedByKey = {};
  state.rows.forEach(r => {
    if (r && r.key && r.flow && r.flow.blocked) blockedByKey[r.key] = r.flow.blocked;
  });
  return {
    rawRows: state.rawRows,
    // The ACTUAL columns, not an assumption: a GitHub Project's columns are its own (the Jira
    // transition contract minus every Jira-only field), and the restore refuses any other set.
    // Old Jira blobs have no `columns` and keep the Jira default.
    columns: (state.columns || []).slice(),
    // …and the source that produced them. The exclusion, missing-field and Status
    // history counts are the only record of what the Project held and could not use; nothing
    // downstream can re-derive them, because the excluded items have no rows.
    githubProject: state.githubProject,
    ...(state.githubRepository ? { githubRepository: 'kind' in state.githubRepository ? {
      kind: 'repositories', repositories: githubRepositoryMembers(state.githubRepository),
      repositoryCount: state.githubRepository.repositoryCount, readAt: state.githubRepository.readAt,
      issueCount: state.githubRepository.issueCount, ciPermissions: state.githubRepository.ciPermissions,
      ciBudgetReset: state.githubRepository.ciBudgetReset,
      ...(state.githubRepository.qualityLimits ? { qualityLimits: state.githubRepository.qualityLimits } : {}),
    } : {
      id: state.githubRepository.id, installationId: state.githubRepository.installationId,
      nameWithOwner: state.githubRepository.nameWithOwner, readAt: state.githubRepository.readAt,
      issueCount: state.githubRepository.issueCount, ciPermissions: state.githubRepository.ciPermissions,
      ciBudgetReset: state.githubRepository.ciBudgetReset, mergedPullRequests: state.githubRepository.mergedPullRequests,
      ...(state.githubRepository.engineeringFlow ? { engineeringFlow: state.githubRepository.engineeringFlow } : {}),
    } } : {}),
    liveBoardConfig: state.liveBoardConfig || null,
    blockedByKey,
    // the cause tags as they stand, plus the dataset they persist under, so a restore
    // shows them and an edit made while viewing the restore lands in the same store record.
    causeTags: Object.fromEntries(Object.entries(state.causeTags || {}).map(([id, tags]) => [id, tags.slice()])),
    causeTagsKey: state.causeTagsKey || null,
  };
}

/** @param {string} name @returns {Promise<boolean>} */
async function saveSnapshot(name) {
  // Two dataset shapes, one snapshot store. A live pull has no CSV text
  // (state.currentCsvText === null is the canonical "this is live data" signal —
  // every CSV path, incl. a snapshot restore, commits it non-null from parseCSVFromText),
  // so the blob carries `live` (JSON normalize-inputs) instead of `csv`. Keyed on
  // currentCsvText, NOT liveActive, so a re-save after restoring a frozen live
  // snapshot (liveActive false) still takes the live branch.
  // Never snapshot an empty dataset. With nothing loaded, state.currentCsvText is null
  // (the "is live" signal) over zero rows — without this guard the live branch would
  // persist that as a "live" snapshot.
  if (state.rows.length === 0) {
    showError('Nothing to snapshot. Load a dataset first.');
    return false;
  }
  /** @type {{live: CapturedLivePayload, csv?: never}|{csv: string, live?: never}} */
  const payload = state.currentCsvText == null
    ? { live: structuredClone(captureLiveSnapshotPayload()) }   // a CI read keeps writing these records while the store below awaits
    : { csv: state.currentCsvText };
  const isLive = payload.live != null;
  const csvName = state.currentCsvName || (isLive ? 'live.snapshot' : 'snapshot.csv');
  const id = newSnapshotId();
  const settings = captureSnapshotSettings();
  const ts = new Date().toISOString();
  // Approximate stored size for the display badge. The exact on-disk footprint
  // inside IndexedDB is browser-dependent, but the payload (CSV text / live JSON)
  // dominates by a comfortable margin so this is good enough.
  const settingsLen = JSON.stringify(settings).length;
  const payloadLen = payload.live ? JSON.stringify(payload.live).length : payload.csv.length;
  const sizeKb = Math.round((payloadLen + settingsLen) / 1024);
  const userName = (name || '').trim();
  try {
    // count() runs inside the same rw transaction as the writes so concurrent
    // saves can't both observe the same existing count and produce duplicate
    // default names. Dexie serialises rw transactions on the same stores.
    await snapshotsDB.transaction('rw', snapshotsDB.meta, snapshotsDB.blobs, async () => {
      const existingCount = userName ? 0 : await snapshotsDB.meta.count();
      const finalName = userName || `Snapshot ${existingCount + 1}`;
      /** @type {CapturedSnapshotMeta} */
      const metaRec = {
        id,
        name: finalName,
        createdAt: ts,
        rowCount: state.rows.length,
        csvName: csvName,
        sizeKb,
        kind: isLive ? 'live' : 'csv',
      };
      await snapshotsDB.meta.put(metaRec);
      // Discriminated blob: a live snapshot stores `live` (normalize inputs), a CSV
      // one stores `csv` (text). loadSnapshot routes on which key is present, so old
      // CSV blobs (no `live`) keep loading unchanged.
      /** @type {CapturedSnapshotBlob} */
      const blob = { id, ...payload, settings, ts };
      await snapshotsDB.blobs.put(blob);
    });
  } catch (e) {
    // QuotaExceededError is the realistic failure mode — IndexedDB still has
    // a (much larger) per-origin cap. We surface the real error name so the
    // user can tell quota-full from a corrupted-db situation.
    /** @type {{name?: unknown, message?: unknown}} */
    const error = Object(e);
    const msg = (e && (error.name || error.message)) || 'unknown error';
    showError(`Could not save snapshot — IndexedDB write failed (${msg}). Delete some old snapshots and try again.`);
    return false;
  }
  state.currentSnapshotId = id;
  await renderSnapshotList();
  return true;
}


/** @param {unknown} stored @returns {{ok: false, refusal: string}|{ok: true, payload: PreparedLivePayload}} */
function prepareStoredLivePayload(stored) {
  /** @type {Record<string, unknown>} */
  const live = Object(stored);
  const source = githubStoredSource(stored);
  if (source.refusal) return { ok: false, refusal: source.refusal };
  /** @param {unknown} row @returns {row is RawIssueRow} */
  const validRow = row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    /** @type {Record<string, unknown>} */
    const cells = Object(row);
    return ['Issue key', 'Issue Key', 'Key', 'Summary', 'Issue Type', 'Type', 'Status', 'Status Category', 'Resolution', 'Priority', 'Assignee', 'Reporter', 'Project key', 'Project name', 'Parent key', 'Parent', 'Custom field (Epic Link)', 'Epic Link']
      .every(key => cells[key] == null || typeof cells[key] === 'string');
  };
  /** @type {unknown} */
  const storedRows = live.rawRows || [];
  if (!Array.isArray(storedRows)) return { ok: false, refusal: 'its stored data no longer parses.' };
  /** @type {unknown[]} */
  const rows = Array.from(storedRows);
  if (!rows.every(validRow)) return { ok: false, refusal: 'its stored data no longer parses.' };
  /** @type {unknown[]} */
  const suppliedColumns = Array.isArray(live.columns) && live.columns.length ? Array.from(live.columns) : JIRA_LIVE_COLUMNS;
  if (!suppliedColumns.every((column) => typeof column === 'string')) return { ok: false, refusal: 'its stored data no longer parses.' };
  /** @type {Record<string, unknown>} */
  const blockedByKey = Object(live.blockedByKey || {});
  const common = { rawRows: rows, columns: suppliedColumns.slice(), liveBoardConfig: live.liveBoardConfig || null,
    blockedByKey, causeTags: sanitizeCauseTags(live.causeTags),
    causeTagsKey: typeof live.causeTagsKey === 'string' && live.causeTagsKey ? live.causeTagsKey : null };
  return { ok: true, payload: source.repository ? { ...common, kind: 'repository', githubProject: null, githubRepository: source.repository }
    : source.project ? { ...common, kind: 'project', githubProject: source.project, githubRepository: null }
      : { ...common, kind: 'jira', githubProject: null, githubRepository: null } };
}

// Re-derive a LIVE-pulled dataset from its persisted normalize inputs — the
// snapshot twin of liveIngestAndRender's post-fetch tail (minus the fetch). No CSV text
// exists, so we hand rawRows / columns / liveBoardConfig to commitDataset, which runs the SHARED normalizeRows chokepoint (detectInputFormat
// auto-routes to the transitions path) and re-attaches the per-key blocked intervals —
// blocked-time is reconstructed AFTER normalize on the live path, so it can't ride the rows.
//
// liveActive stays FALSE: a restored snapshot is FROZEN data, not an active connection,
// so the desktop "Change board / Disconnect / Refresh" chip (gated on liveActive) stays
// hidden — you can't refresh a frozen pull. currentCsvText stays null so a re-save
// re-takes the live branch. The captured workflowDefinition (stashed into
// pendingWorkflowDefinition by loadSnapshot's settings block, before this runs)
// SUPERSEDES the liveBoardConfig seed inside normalizeRows, so the restored board
// matches exactly what was on screen at save time.
// The blob is untrusted, so the GitHub half is validated FIRST, before a single state write:
// a Project and its rows that no longer agree, or a value GitHub could not have returned, is
// refused and the caller keeps the dashboard in hand. Returns the refusal clause, or '' when
// the blob was restored. `view` is loadSnapshot's settings, in force for the commit and put
// back by it on a refusal. `savedBeforeVocabulary` marks the restored Project as one a build
// before the work item type vocabulary saved, so githubIssueLabelConfig(...).defaults selects its saved label table.
/** @param {unknown} live @param {string} csvName @param {DatasetView} view @param {boolean} savedBeforeVocabulary @returns {string} */
function restoreLiveSnapshot(live, csvName, view, savedBeforeVocabulary) {
  const prepared = prepareStoredLivePayload(live);
  if (!prepared.ok) return prepared.refusal;
  const payload = prepared.payload;
  if (payload.githubProject && savedBeforeVocabulary) payload.githubProject.legacyLabelDefaults = true;
  const source = { project: payload.githubProject, repository: payload.githubRepository };
  const outcome = commitDataset({
    rawRows: payload.rawRows,
    columns: payload.columns,
    liveBoardConfig: payload.liveBoardConfig,
    githubProject: payload.githubProject,
    githubRepository: payload.githubRepository,
    liveActive: false,       // frozen restore, not a live connection
    csvParseErrors: [],      // frozen-live restore carries no Papa errors
    currentCsvText: null,    // live data has no CSV text (matches the live pull)
    currentCsvName: csvName,
    view,
    blockedFor: r => payload.blockedByKey[r.key] || null,
    causeTags: {
      key: payload.causeTagsKey,
      tags: payload.causeTags.tags,
      readIssue: payload.causeTags.dropped > 0 ? { dropped: payload.causeTags.dropped } : null,
    },
  });
  if (!outcome.ok) {
    // A crash partway is loadSnapshot's "Could not load snapshot" (its outer catch).
    if (outcome.error) throw outcome.error;
    // Zero rows: don't paint blank charts (the "no silent empty charts" hard constraint).
    // saveSnapshot refuses to persist a 0-row dataset, so this only fires on a corrupted /
    // cross-version blob whose stored rawRows no longer normalize. loadSnapshot (our only
    // caller) owns the error message — showing one here too would stack a second, redundant
    // banner. With no prior dataset the header names no dataset to keep showing, so leave a
    // sensible terminal one.
    if (!outcome.hadPrior) {
      const el = document.getElementById('fileStatus');
      if (el) el.textContent = `Could not rebuild · ${csvName}`;
    }
    return 'its stored data no longer parses.';
  }
  renderDashboard();
  // Frozen GitHub sources keep their own chooser copy.
  // A Project or repository Snapshot saved while merged pull requests or CI results were still being read keeps the rest unread.
  const ciUnfinished = payload.rawRows.some(row => (/** @type {GithubQualityMetadata|undefined} */ (row.github))?.closingPrReviews?.some(record => record.ci?.kind === 'notread'));
  const unfinished = githubMergedNotRead() ? ', merged pull requests unfinished' : ciUnfinished ? ', CI results unfinished' : '';
  setFileStatus(`${state.rows.length} issues${unfinished}`, csvName, source.repository ? GITHUB_REPOSITORY_SOURCE.ejectCopy
    : source.project ? GITHUB_EJECT_COPY : FILE_EJECT_COPY);
  return '';
}

/** @param {string} id @returns {Promise<void>} */
async function loadSnapshot(id) {
  try {
    const [storedEntry, storedBlob] = await Promise.all([
      snapshotsDB.meta.get(id),
      snapshotsDB.blobs.get(id),
    ]);
    if (!storedEntry || !storedBlob) { showError('Snapshot not found.'); return; }
    /** @type {Record<string, unknown>} */
    const entry = Object(storedEntry);
    /** @type {Record<string, unknown>} */
    const blob = Object(storedBlob);

    // Close the stage-editor modal (top-level, survives the rebuild) so a restore can't
    // leave a modal open over a different dataset's grid. The drawer closes via the
    // renderDashboard rebuild + the beginNewDataset reset.
    closeStageEditorModal();

    // The Snapshot's settings travel inside the commit as its `view`: in force BEFORE the
    // normalize, so beginNewDataset / normalize pick up the right defaults, and put back by
    // the commit when the restore is refused (a corrupt / cross-version blob whose stored
    // rows no longer normalize), whether or not there was a prior dataset — these fields
    // are not reset by a subsequent parse, so the NEXT upload would otherwise parse under a
    // snapshot that never loaded. Filters get reapplied after parse anyway.
    const { settings: s, view } = prepareSnapshotSettings(blob.settings);

    // Rebuild rows/columns/filterable-cols, then render. Flag the restore: both
    // routes run normalizeRows → renderDashboard SYNCHRONOUSLY here mid-restore, so
    // the flag stops renderDashboard re-reading the localStorage activeTab over the
    // snapshot's captured tab. Route on the blob shape: a live snapshot carries
    // `live` (normalize inputs, no CSV text), a CSV one carries `csv`. Old CSV blobs
    // have no `live` key → the CSV path, unchanged. A `csv` that is not text is refused
    // without a parse: the parser throws on it before any callback.
    state.snapshotRestoreInProgress = true;
    // Read before the route: a refused restore leaves the prior dataset's rows in place, so
    // the count afterwards cannot say whether there was one.
    const hadRows = state.rows.length > 0;
    const csvName = typeof entry.csvName === 'string' ? entry.csvName : '';
    const refusal = entry.csvName && typeof entry.csvName !== 'string' ? 'its stored data no longer parses.' : blob.live
      ? restoreLiveSnapshot(blob.live, csvName || 'live.snapshot', view, !CHILD_SPLIT_EXCLUSIONS.includes(s.childSplitExclusion))
      : (typeof blob.csv === 'string' && parseCSVFromText(blob.csv, csvName || 'snapshot.csv', /* persist */ false, { view }) ? '' : 'its stored data no longer parses.');
    state.snapshotRestoreInProgress = false;

    // the restore was refused. commitDataset has already put the prior dataset and
    // every setting in `view` back, and the restore fn bailed BEFORE renderDashboard, so the
    // prior dashboard is intact, on screen and in state: only the honest error is left to
    // show. A live blob can also refuse BEFORE the commit (a GitHub half that no longer holds
    // together), which leaves the status / workflow / label overrides staged above for the
    // NEXT dataset's normalize to persist, so they are discarded here. currentSnapshotId is
    // deliberately left unchanged (the failed snapshot never became the current one).
    if (refusal) {
      state.pendingStatusOverrides = null;
      state.pendingWorkflowDefinition = null;
      state.pendingGithubLabelTypes = null;
      showError(hadRows
        ? `Could not rebuild this saved snapshot — ${refusal} Kept the current dataset.`
        : 'Could not rebuild this saved snapshot — its stored data no longer parses.');
      await renderSnapshotList();
      return;
    }

    // After parse, restore filter selections (these depend on filterableCols
    // existing). beginNewDataset runs during parseCSVFromText.
    restoreSnapshotFilters(s);
    // A Project Snapshot saved before labels typed items: its "(none)" choice governs them.
    if (state.githubProject && s.githubLabelTypes == null) githubAdmitLabelTypesToFilter();
    // Re-render the filter checkboxes from the restored selection: renderDashboard
    // (above) built them all-checked because filters hadn't been restored yet, so
    // without this the panel would claim every value is selected while the metrics
    // use the narrowed set.
    buildFilters();
    state.currentSnapshotId = id;
    refresh();
    await renderSnapshotList();
  } catch (e) {
    state.snapshotRestoreInProgress = false;
    // a throw mid-restore BEFORE the commit (which clears them itself when it fails)
    // leaves these set; they'd otherwise persist onto the NEXT dataset.
    state.pendingStatusOverrides = null;
    state.pendingWorkflowDefinition = null;
    state.pendingGithubLabelTypes = null;
    console.error(e);
    /** @type {{name?: unknown, message?: unknown}} */
    const error = Object(e);
    showError('Could not load snapshot: ' + (error.message || error.name));
  }
}
