// Checked Snapshot storage. Large dataset blobs stay separate from the small panel index.
/**
 * @typedef {{id: string, name: string, createdAt: string, rowCount: number,
 *   csvName: string, sizeKb: number, kind: 'csv'|'live'}} CapturedSnapshotMeta
 * @typedef {{datasetKey: string, tags: Record<string, string[]>, updatedAt: string}} StoredCauseTags
 * @typedef {{id: unknown, name: unknown, createdAt: unknown, rowCount: unknown,
 *   csvName: unknown, sizeKb: unknown}} LegacySnapshotMeta
 * @typedef {{id: unknown, csv: unknown, settings: unknown, ts: unknown}} LegacySnapshotBlob
 */

const snapshotsDB = new Dexie('flowDashSnapshots');
snapshotsDB.version(1).stores({
  meta: 'id, createdAt',
  blobs: 'id',
});
// cause tags typed on blocked episodes, one record per live dataset
// ({ datasetKey, tags: { [blockedEpisodeId]: string[] }, updatedAt }). Additive bump: the
// two earlier stores are unchanged, so an existing database upgrades in place.
snapshotsDB.version(2).stores({
  meta: 'id, createdAt',
  blobs: 'id',
  causeTags: 'datasetKey',
});
// Continuation revisions are immutable; their numeric keys establish confirmation order.
snapshotsDB.version(3).stores({
  meta: 'id, createdAt',
  blobs: 'id',
  causeTags: 'datasetKey',
  githubContinuations: '++id,targetProjectId',
});
// The last successful pull of each source, kept for offline use. One record per source,
// keyed "jira" or "github-project". Additive bump: the four earlier stores are unchanged.
snapshotsDB.version(4).stores({
  meta: 'id, createdAt',
  blobs: 'id',
  causeTags: 'datasetKey',
  githubContinuations: '++id,targetProjectId',
  livePulls: 'source',
});
// One saved copy per board, its small summary apart from its data. Version 5 carries every livePulls
// record over and deletes none; version 6 then drops that table. A version with an upgrader must never change.
snapshotsDB.version(5).stores({
  meta: 'id, createdAt',
  blobs: 'id',
  causeTags: 'datasetKey',
  githubContinuations: '++id,targetProjectId',
  livePulls: 'source',
  boardCopies: 'id, source',
  boardCopyData: 'id',
}).upgrade(boardCopiesCarryLivePulls);
snapshotsDB.version(6).stores({
  meta: 'id, createdAt',
  blobs: 'id',
  causeTags: 'datasetKey',
  githubContinuations: '++id,targetProjectId',
  livePulls: null,
  boardCopies: 'id, source',
  boardCopyData: 'id',
});
/** @typedef {{id: string, source: LiveSavedPullKey, format: 2, identity: string, account: string, accountKey: string,
 *   pulledAt: string, name: string, datasetName: string|null, partial: {failed: number, kinds: LivePartialKinds}|null,
 *   restore: object|null, repositories: string[], githubUserId?: string}} LiveSavedPullRecord
 * @typedef {{id: string, live: CapturedLivePayload}} BoardCopyData
 * @typedef {{copies: LiveSavedPullRecord[], unreadable: IDBValidKey[]}|{failed: string}} BoardCopiesListing */
/** @typedef {{targetProjectId: string, attachment: GithubContinuation}} StoredGithubContinuation
 * @typedef {{kind: 'absent'}|{kind: 'valid', attachment: GithubContinuation}|{kind: 'invalid', reason: string}} GithubContinuationLookup */

/** @param {string} projectId @returns {Promise<GithubContinuationLookup>} */
async function loadGithubContinuation(projectId) {
  try {
    const records = await snapshotsDB.githubContinuations.where('targetProjectId').equals(projectId).toArray();
    if (!records.length) return { kind: 'absent' };
    let latest = null;
    for (const raw of records) {
      /** @type {Record<string, unknown>} */
      const record = Object(raw);
      if (!Number.isSafeInteger(record.id) || /** @type {number} */ (record.id) <= 0) {
        return { kind: 'invalid', reason: 'The stored continuation revision is corrupt. Attach a fresh complete history record; the current dataset was kept.' };
      }
      if (!latest || /** @type {number} */ (record.id) > /** @type {number} */ (latest.id)) latest = record;
    }
    /** @type {{kind: 'invalid', reason: string}} */
    const invalidLatest = { kind: 'invalid', reason: 'The latest stored continuation record is corrupt. Attach a fresh complete history record; the current dataset was kept.' };
    if (!githubHasExactKeys(latest, ['id', 'targetProjectId', 'attachment'])) {
      return invalidLatest;
    }
    const checked = githubContinuationFrom(latest && latest.attachment);
    if (!checked.valid || checked.value.target.projectId !== projectId) {
      return invalidLatest;
    }
    return { kind: 'valid', attachment: checked.value };
  } catch {
    return { kind: 'invalid', reason: 'Could not read the stored continuation history on this device. Retry the Project read when storage is available; the current dataset was kept.' };
  }
}

/** @param {GithubContinuation} attachment @returns {Promise<boolean>} */
async function saveGithubContinuation(attachment) {
  try {
    await snapshotsDB.githubContinuations.add({ targetProjectId: attachment.target.projectId, attachment });
    return true;
  } catch {
    showError('Could not save continuation history on this device. Free local storage or restore access, then confirm the original file again. The current dataset was kept.');
    return false;
  }
}

// Read a dataset's tags. Never throws: an unreadable store reports readIssue 'unreadable'
// (the pull must not fail because a local table is broken), a corrupt record reports the
// dropped count, a clean read reports null.
/** @param {string|null|undefined} datasetKey
 * @returns {Promise<{tags: Record<string, string[]>, readIssue: ForecastState['causeTagsReadIssue']}>} */
async function loadCauseTags(datasetKey) {
  if (!datasetKey) return { tags: {}, readIssue: null };
  let rec;
  try {
    rec = /** @type {Record<string, unknown>|null|undefined} */ (await snapshotsDB.causeTags.get(datasetKey));
  } catch (e) {
    console.warn('Cause tags: could not read the store.', e);
    return { tags: {}, readIssue: 'unreadable' };
  }
  if (!rec) return { tags: {}, readIssue: null };
  const { tags, dropped } = sanitizeCauseTags(rec.tags);
  return { tags, readIssue: dropped > 0 ? { dropped } : null };
}
// Write ONE change to ONE episode's tags ({ add: tag } or { remove: tag }): read the record,
// merge the change into the STORED list for that episode, write it back, inside one rw
// transaction. A delta rather than the caller's whole list, so a tag added while viewing a
// restored (older) snapshot joins whatever the store holds for that episode by now instead
// of replacing it, and a removal takes away only that tag. A failed write is disclosed, never
// silent: the change still applies for this session (state already holds it). Returns whether
// the write landed.
/** @param {string|null|undefined} datasetKey
 * @param {string} episodeId
 * @param {{add?: string|null, remove?: string|null}|null|undefined} change
 * @returns {Promise<boolean>} */
async function persistCauseTagChange(datasetKey, episodeId, change) {
  if (!datasetKey) return false;
  try {
    await snapshotsDB.transaction('rw', snapshotsDB.causeTags, async () => {
      const rec = /** @type {Record<string, unknown>|null|undefined} */ (await snapshotsDB.causeTags.get(datasetKey));
      const stored = sanitizeCauseTags(rec ? rec.tags : null).tags;
      let list = stored[episodeId] || [];
      if (change && change.add != null && !list.includes(change.add)) list = [...list, change.add];
      if (change && change.remove != null) list = list.filter(tag => tag !== change.remove);
      if (list.length) stored[episodeId] = list; else delete stored[episodeId];
      await snapshotsDB.causeTags.put({ datasetKey, tags: stored, updatedAt: new Date().toISOString() });
    });
    return true;
  } catch (e) {
    const msg = (e && (/** @type {{name?: unknown}} */ (e).name || /** @type {{message?: unknown}} */ (e).message)) || 'unknown error';
    showError(`Could not save the cause tag (${msg}); it applies for this session only.`);
    return false;
  }
}

/** @param {unknown} e @returns {string} */
function savedPullErrorName(e) {
  return e instanceof Error && e.name ? e.name : 'unknown error';
}

// A saved copy's id: its source key, then the identity of the board, Project or repositories it holds.
/** @param {LiveSavedPullKey} key @param {string} identity */
function boardCopyId(key, identity) {
  return `${key}|${identity}`;
}
/** @param {string} id @returns {LiveSavedPullKey} */
function boardCopyKey(id) {
  return /** @type {LiveSavedPullKey} */ (id.split('|', 1)[0]);
}

/** @type {Record<LiveSavedPullKey, PreparedLivePayload['kind']>} */
const BOARD_COPY_PAYLOAD_KINDS = { jira: 'jira', 'github-project': 'project', 'github-repository': 'repository' };
const BOARD_COPY_SUMMARY_KEYS = ['id', 'source', 'format', 'identity', 'account', 'accountKey', 'pulledAt', 'name', 'datasetName',
  'partial', 'restore', 'repositories'];

// A stored summary as saveBoardCopy writes it, or null. It is untrusted: any field out of that shape refuses it.
/** @param {unknown} raw @returns {LiveSavedPullRecord|null} */
function boardCopySummaryFrom(raw) {
  /** @type {Record<string, unknown>} */
  const record = Object(raw);
  const keys = record.source === 'github-project' && githubUserIdFrom(record.githubUserId) !== null
    ? [...BOARD_COPY_SUMMARY_KEYS, 'githubUserId'] : BOARD_COPY_SUMMARY_KEYS;
  if (!githubHasExactKeys(raw, keys)) return null;
  const partial = /** @type {Record<string, unknown>|null} */ (record.partial);
  const partialValid = partial === null || (githubHasExactKeys(partial, ['failed', 'kinds'])
    && Number.isSafeInteger(partial.failed) && /** @type {number} */ (partial.failed) >= 0
    && (partial.kinds === null || (Array.isArray(partial.kinds) && partial.kinds.every(entry => githubHasExactKeys(entry, ['kind', 'count'])
      && typeof entry.kind === 'string' && Number.isSafeInteger(entry.count)))));
  const valid = typeof record.source === 'string' && Object.hasOwn(BOARD_COPY_PAYLOAD_KINDS, record.source)
    && typeof record.identity === 'string' && record.id === boardCopyId(/** @type {LiveSavedPullKey} */ (record.source), record.identity)
    && record.format === 2 && typeof record.account === 'string' && typeof record.accountKey === 'string'
    && typeof record.name === 'string' && (record.datasetName === null || typeof record.datasetName === 'string')
    && typeof record.pulledAt === 'string' && !Number.isNaN(Date.parse(record.pulledAt)) && partialValid
    && (record.restore === null || (typeof record.restore === 'object' && !Array.isArray(record.restore)))
    && Array.isArray(record.repositories) && record.repositories.every(name => typeof name === 'string');
  return valid ? /** @type {LiveSavedPullRecord} */ (raw) : null;
}

// Keep the dataset on screen as the offline copy of its board. Both rows are built now, from clones, because the write
// happens after the caller has moved on; the write is not awaited, so a commit never waits on the device, and a refusal
// is disclosed rather than silent. A saved copy is no longer one a deletion withdrew.
/** @param {{key: LiveSavedPullKey, identity: string, account: string, accountKey: string, name: string,
 *   partial: LiveSavedPullRecord['partial'], restore: LiveSavedPullRecord['restore'], repositories: string[], githubUserId?: string}} copy */
function saveBoardCopy({ key, identity, account, accountKey, name, partial, restore, repositories, githubUserId }) {
  const id = boardCopyId(key, identity);
  /** @type {LiveSavedPullRecord} */
  const summary = {
    id, source: key, format: 2, identity, account, accountKey, pulledAt: new Date().toISOString(), name,
    datasetName: state.currentCsvName, partial: structuredClone(partial), restore: structuredClone(restore), repositories: [...repositories],
    ...(key === 'github-project' && githubUserId !== undefined ? { githubUserId } : {}),
  };
  /** @type {BoardCopyData} */
  const data = { id, live: structuredClone(captureLiveSnapshotPayload()) };
  let stored = false;
  snapshotsDB.transaction('rw', snapshotsDB.boardCopies, snapshotsDB.boardCopyData, async () => {
    // An unverified Project read cannot replace a copy tied to a verified account.
    if (key === 'github-project' && githubUserId === undefined) {
      const prior = boardCopySummaryFrom(await snapshotsDB.boardCopies.get(id));
      if (prior?.githubUserId !== undefined) return;
    }
    await snapshotsDB.boardCopies.put(summary);
    await snapshotsDB.boardCopyData.put(data);
    stored = true;
  }).then(() => { if (stored) state.boardCopiesWithdrawn.delete(id); }, e => {
    showError(`Could not save this board on this device for offline use (${savedPullErrorName(e)}). The board is loaded; free local storage to keep an offline copy.`);
  }).finally(refreshBoardCopies);
  return summary.pulledAt;
}

// Every saved copy's summary, newest first, read from the summaries alone. A summary not in the saved format is not
// listed: its id is named in `unreadable`, or its primary key where the id cannot be read. Never rejects.
/** @returns {Promise<BoardCopiesListing>} */
async function listBoardCopies() {
  /** @type {{raw: unknown, key: IDBValidKey}[]} */
  const stored = [];
  try {
    await snapshotsDB.boardCopies.toCollection().each((raw, cursor) => { stored.push({ raw, key: cursor.primaryKey }); });
  } catch (e) {
    console.warn('Saved board copies could not be listed.', e);
    return { failed: savedPullErrorName(e) };
  }
  /** @type {LiveSavedPullRecord[]} */
  const copies = [];
  /** @type {IDBValidKey[]} */
  const unreadable = [];
  for (const { raw, key } of stored) {
    const record = boardCopySummaryFrom(raw);
    if (record) copies.push(record);
    else unreadable.push(key);
  }
  copies.sort((a, b) => Date.parse(b.pulledAt) - Date.parse(a.pulledAt));
  return { copies, unreadable };
}

// Read the saved copies into state.boardCopies and repaint the Boards switcher. Only the newest read lands, so a slower
// earlier one cannot paint over it. Never rejects.
let boardCopiesReads = 0;
async function refreshBoardCopies() {
  const read = ++boardCopiesReads;
  const listing = await listBoardCopies();
  if (read !== boardCopiesReads) return;
  state.boardCopies = listing;
  renderBoardSwitcher();
}

/** @typedef {{kind: 'valid', record: LiveSavedPullRecord, payload: PreparedLivePayload}} LiveSavedPullValid
 * @typedef {{kind: 'absent'}|LiveSavedPullValid|{kind: 'invalid', reason: string}} LiveSavedPullLookup */

// A caller can decline a valid summary before the copy's data is read. Invalid summaries and payloads are logged
// and never shown. Never rejects.
/** @param {string} id @param {(record: LiveSavedPullRecord) => boolean} [acceptRecord] @returns {Promise<LiveSavedPullLookup>} */
async function loadBoardCopy(id, acceptRecord) {
  /** @param {string} reason @returns {{kind: 'invalid', reason: string}} */
  const invalid = reason => {
    console.warn(`Saved board copy ${id}: ${reason}`);
    return { kind: 'invalid', reason };
  };
  let record;
  /** @type {unknown} */
  let data;
  try {
    const stored = await snapshotsDB.boardCopies.get(id);
    if (stored === undefined) return { kind: 'absent' };
    record = boardCopySummaryFrom(stored);
    if (!record) return invalid('its fields are not the saved format.');
    if (acceptRecord && !acceptRecord(record)) return { kind: 'absent' };
    data = await snapshotsDB.boardCopyData.get(id);
  } catch (e) {
    return invalid(`could not be read (${savedPullErrorName(e)}).`);
  }
  if (!githubHasExactKeys(data, ['id', 'live'])) return invalid('its data is missing.');
  const prepared = prepareStoredLivePayload(/** @type {Record<string, unknown>} */ (data).live);
  if (!prepared.ok) return invalid(prepared.refusal);
  if (prepared.payload.kind !== BOARD_COPY_PAYLOAD_KINDS[record.source]) return invalid('its data is from another source.');
  return { kind: 'valid', record, payload: prepared.payload };
}

// The newest readable copy from a source, by when it was pulled. Copies that exist but none of which can be read are
// invalid. Never rejects.
/** @param {LiveSavedPullKey} key @returns {Promise<LiveSavedPullLookup>} */
async function loadLatestBoardCopy(key) {
  /** @type {unknown[]} */
  let stored;
  try {
    stored = await snapshotsDB.boardCopies.where('source').equals(key).toArray();
  } catch (e) {
    const reason = `could not be read (${savedPullErrorName(e)}).`;
    console.warn(`Saved ${key} copies: ${reason}`);
    return { kind: 'invalid', reason };
  }
  if (!stored.length) return { kind: 'absent' };
  const latest = liveLatestSavedPull(stored.map(boardCopySummaryFrom).filter(record => record !== null));
  if (!latest) {
    const reason = 'none of them is in the saved format.';
    console.warn(`Saved ${key} copies: ${reason}`);
    return { kind: 'invalid', reason };
  }
  return loadBoardCopy(latest.id);
}

// Every delete is one transaction over both tables, so a copy is never left half deleted, and a copy saved meanwhile
// is not read stale. Each rejects on a storage error, once the list of copies is read again; the caller words the failure.
/** @param {() => Promise<unknown[]>} gather */
function boardCopiesDelete(gather) {
  return snapshotsDB.transaction('rw', snapshotsDB.boardCopies, snapshotsDB.boardCopyData, async () => {
    const ids = /** @type {IDBValidKey[]} */ (await gather());
    await snapshotsDB.boardCopies.bulkDelete(ids);
    await snapshotsDB.boardCopyData.bulkDelete(ids);
  }).finally(refreshBoardCopies);
}
/** @param {IDBValidKey} id @returns {Promise<void>} */
function deleteBoardCopy(id) {
  return boardCopiesDelete(async () => [id]);
}
/** @param {LiveSavedPullKey[]} keys @returns {Promise<void>} */
function deleteBoardCopiesOf(keys) {
  return boardCopiesDelete(() => snapshotsDB.boardCopies.where('source').anyOf(keys).primaryKeys());
}
// Tagged Projects use their account ID and stay on disk when that ID cannot be confirmed.
/** @param {LiveSavedPullKey[]} keys @param {string} accountKey @param {string|null} [githubUserId] @returns {Promise<void>} */
function deleteBoardCopiesOfOtherAccount(keys, accountKey, githubUserId = null) {
  return boardCopiesDelete(async () => (await snapshotsDB.boardCopies.where('source').anyOf(keys).toArray())
    .map(raw => /** @type {Record<string, unknown>} */ (Object(raw)))
    .filter(summary => {
      const savedId = summary.source === 'github-project' ? githubUserIdFrom(summary.githubUserId) : null;
      return savedId !== null ? githubUserId !== null && savedId !== githubUserId : summary.accountKey !== accountKey;
    }).map(summary => summary.id));
}

// Version 5's upgrade: every record of the one-per-source table becomes a summary and a data row, and none is deleted.
// Only `format` is interpreted: format 1 becomes 2, and any other stays as it was, so it is kept and stays unreadable.
// A carried copy gets the reload details its record can be matched to, else none.
/** @param {SnapshotUpgradeTransaction} tx */
async function boardCopiesCarryLivePulls(tx) {
  const records = await tx.table('livePulls').toArray();
  /** @type {Record<string, unknown>} */
  const remembered = Object(liveReadRestore('jira'));
  const lastPull = /** @type {Record<string, unknown>} */ (Object(remembered.lastPull));
  const summaries = [];
  const data = [];
  for (const raw of records) {
    const { live, ...fields } = /** @type {Record<string, unknown>} */ (Object(raw));
    const identity = typeof fields.identity === 'string' ? fields.identity : '';
    const id = `${String(fields.source)}|${identity}`;
    let restore = null;
    if (fields.source === 'github-project' && identity) restore = { source: 'github-project', projectRef: identity };
    if (fields.source === 'jira' && typeof remembered.site === 'string' && typeof lastPull.project === 'string' && lastPull.project
      && liveDatasetKey(remembered.site, lastPull.project, /** @type {number|null|undefined} */ (lastPull.boardId)) === identity) {
      restore = remembered;
    }
    /** @type {unknown} */
    const repositories = fields.source === 'github-project' ? Object(Object(live).githubProject).repositories : [];
    summaries.push({ ...fields, id, format: fields.format === 1 ? 2 : fields.format, restore,
      repositories: Array.isArray(repositories)
        ? repositories.map(repository => Object(repository).nameWithOwner).filter(name => typeof name === 'string') : [] });
    data.push({ id, live });
  }
  await tx.table('boardCopies').bulkPut(summaries);
  await tx.table('boardCopyData').bulkPut(data);
}

// Legacy localStorage keys we migrate FROM exactly once, then delete.
const SNAPSHOTS_LEGACY_KEYS = {
  list: 'flowDash.snapshots.list.v1',
  prefix: 'flowDash.snapshots.',
  migrated: 'flowDash.snapshots.migratedToIDB.v1',
};

// One-shot migration. Runs on first load. Reads the old localStorage
// index + per-snapshot blobs, writes them into IndexedDB, then removes the
// localStorage keys. Idempotent via the `migrated` flag — we never re-run.
// Silent: a migration failure is logged but doesn't surface to the user; the
// old data stays in localStorage so a later attempt can still pick it up.
/** @returns {Promise<void>} */
async function migrateSnapshotsFromLocalStorageOnce() {
  try {
    if (localStorage.getItem(SNAPSHOTS_LEGACY_KEYS.migrated) === '1') return;
    const raw = localStorage.getItem(SNAPSHOTS_LEGACY_KEYS.list);
    if (!raw) {
      // No legacy data — mark done so we don't keep checking.
      localStorage.setItem(SNAPSHOTS_LEGACY_KEYS.migrated, '1');
      return;
    }
    /** @type {unknown} */
    const list = JSON.parse(raw);
    if (!Array.isArray(list) || list.length === 0) {
      localStorage.setItem(SNAPSHOTS_LEGACY_KEYS.migrated, '1');
      return;
    }
    /** @type {LegacySnapshotMeta[]} */
    const metaRecs = [];
    /** @type {LegacySnapshotBlob[]} */
    const blobRecs = [];
    for (const entry of /** @type {LegacySnapshotMeta[]} */ (list)) {
      const blobRaw = localStorage.getItem(SNAPSHOTS_LEGACY_KEYS.prefix + entry.id);
      if (!blobRaw) continue;
      /** @type {unknown} */
      let parsed;
      try { parsed = JSON.parse(blobRaw); } catch (e) { continue; }
      metaRecs.push({
        id: entry.id,
        name: entry.name,
        createdAt: entry.createdAt,
        rowCount: entry.rowCount,
        csvName: entry.csvName,
        sizeKb: entry.sizeKb,
      });
      blobRecs.push({
        id: entry.id,
        csv: /** @type {Record<string, unknown>} */ (parsed).csv,
        settings: /** @type {Record<string, unknown>} */ (parsed).settings,
        ts: /** @type {Record<string, unknown>} */ (parsed).ts,
      });
    }
    if (metaRecs.length) {
      await snapshotsDB.transaction('rw', snapshotsDB.meta, snapshotsDB.blobs, async () => {
        await snapshotsDB.meta.bulkPut(metaRecs);
        await snapshotsDB.blobs.bulkPut(blobRecs);
      });
    }
    // Only clear localStorage after the IDB writes have committed.
    try { localStorage.removeItem(SNAPSHOTS_LEGACY_KEYS.list); } catch (e) {}
    for (const entry of /** @type {LegacySnapshotMeta[]} */ (list)) {
      try { localStorage.removeItem(SNAPSHOTS_LEGACY_KEYS.prefix + entry.id); } catch (e) {}
    }
    localStorage.setItem(SNAPSHOTS_LEGACY_KEYS.migrated, '1');
    if (metaRecs.length) console.info(`Migrated ${metaRecs.length} snapshot(s) from localStorage to IndexedDB.`);
  } catch (e) {
    console.warn('Snapshot migration to IndexedDB failed (will retry next load):', e);
  }
}

/** @returns {Promise<unknown[]>} */
async function listSnapshots() {
  try {
    // createdAt is an ISO string; lexical sort matches chronological order.
    // Reverse so newest is first.
    return await snapshotsDB.meta.orderBy('createdAt').reverse().toArray();
  } catch (e) {
    console.warn('Failed to list snapshots:', e);
    return [];
  }
}

/** @param {string} id @returns {Promise<void>} */
async function deleteSnapshot(id) {
  // Dexie auto-rolls back the rw transaction if either delete throws — both
  // stores commit or neither do, so we can't end up with an orphan record.
  // We do still surface an error to the user when the transaction itself
  // fails (quota, db-open errors, etc.) so the click doesn't look ignored.
  try {
    await snapshotsDB.transaction('rw', snapshotsDB.meta, snapshotsDB.blobs, async () => {
      await snapshotsDB.meta.delete(id);
      await snapshotsDB.blobs.delete(id);
    });
  } catch (e) {
    console.warn('Delete failed:', e);
    const msg = (e && (/** @type {{name?: unknown}} */ (e).name || /** @type {{message?: unknown}} */ (e).message)) || 'unknown error';
    showError(`Could not delete snapshot (${msg}). The snapshot has been left in place.`);
    return;
  }
  if (state.currentSnapshotId === id) state.currentSnapshotId = null;
  await renderSnapshotList();
}

/** @param {string} id @param {string|null|undefined} newName @returns {Promise<void>} */
async function renameSnapshot(id, newName) {
  const entry = /** @type {Record<string, unknown>|null|undefined} */ (await snapshotsDB.meta.get(id));
  if (!entry) return;
  entry.name = (newName || '').trim() || entry.name;
  // Surface a write failure rather than swallow it — Rename is a live in-page
  // path, so a quota/db error must not be a silent unhandled rejection.
  // Mirrors deleteSnapshot's error handling; the re-render below then shows the
  // unchanged (persisted) name.
  try {
    // Rename round-trips old metadata, including fields outside the current write contract.
    const meta = /** @type {{put(value: unknown): Promise<unknown>}} */ (snapshotsDB.meta);
    await meta.put(entry);
  } catch (e) {
    const msg = (e && (/** @type {{name?: unknown}} */ (e).name || /** @type {{message?: unknown}} */ (e).message)) || 'unknown error';
    showError(`Could not rename snapshot (${msg}). The snapshot has been left unchanged.`);
  }
  await renderSnapshotList();
}

