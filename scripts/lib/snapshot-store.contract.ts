// Compile-only handoffs exercise the actual checked store and current capture producers.
const storeSettings = captureSnapshotSettings();
const storeLivePayload = captureLiveSnapshotPayload();
const storeMeta: CapturedSnapshotMeta = {id: 'current', name: 'Saved', createdAt: '2026-01-01T00:00:00Z',
  rowCount: 4, csvName: 'issues.csv', sizeKb: 2, kind: 'csv'};
snapshotsDB.meta.put(storeMeta);
snapshotsDB.blobs.put({id: 'csv', csv: 'Issue key\nA-1', ts: '2026-01-01T00:00:00Z', settings: storeSettings});
snapshotsDB.blobs.put({id: 'live', live: storeLivePayload, ts: '2026-01-01T00:00:00Z', settings: storeSettings});
snapshotsDB.causeTags.put({datasetKey: 'board', tags: {'A-1@1': ['Review']}, updatedAt: '2026-01-01T00:00:00Z'});
const storeTagsRead = loadCauseTags('board');
storeTagsRead.then(result => {
  const causeTags: NonNullable<DatasetCommit['causeTags']> = {key: 'board', ...result};
});
const storeChange: Promise<boolean> = persistCauseTagChange('board', 'A-1@1', {add: 'Review', remove: null});
persistCauseTagChange(null, 'A-1@1', null);
const storeMigration: Promise<void> = migrateSnapshotsFromLocalStorageOnce();
const storeList: Promise<unknown[]> = listSnapshots();
const storeRename: Promise<void> = renameSnapshot('current', 'Renamed');
const storeDelete: Promise<void> = deleteSnapshot('current');
const storeUnknown: unknown = JSON.parse('{}');
const storeMetaRead: Promise<unknown> = snapshotsDB.meta.get('old');
const storeBlobRead: Promise<unknown> = snapshotsDB.blobs.get('old');
const storeTagsRecordRead: Promise<unknown> = snapshotsDB.causeTags.get('old');
storeMetaRead.then(value => {
  // @ts-expect-error Stored metadata has not been validated as a current record.
  const current: CapturedSnapshotMeta = value;
});
storeBlobRead.then(value => {
  // @ts-expect-error Stored blobs have not passed runtime preparation.
  const current: CapturedSnapshotBlob = value;
});
storeTagsRecordRead.then(value => {
  // @ts-expect-error Stored tags have not been sanitized.
  const current: StoredCauseTags = value;
});
// Literal legacy projections preserve odd unknown-valued fields rather than validating them.
snapshotsDB.meta.bulkPut([{id: storeUnknown, name: null, createdAt: 42, rowCount: 'old-count', csvName: false, sizeKb: null}]);
snapshotsDB.blobs.bulkPut([{id: storeUnknown, csv: null, settings: {opaque: true}, ts: 42}]);
// @ts-expect-error Current metadata row counts are numeric at the write boundary.
snapshotsDB.meta.put({...storeMeta, rowCount: '4'});
// @ts-expect-error Current blob timestamps are text.
snapshotsDB.blobs.put({id: 'bad', csv: '', settings: storeSettings, ts: 42});
// @ts-expect-error Current cause-tag timestamps are text.
snapshotsDB.causeTags.put({datasetKey: 'board', tags: {}, updatedAt: 42});
// @ts-expect-error Current cause tags contain only text tags.
snapshotsDB.causeTags.put({datasetKey: 'board', tags: {'A-1@1': [42]}, updatedAt: 'text'});
// @ts-expect-error Current CSV content is text.
snapshotsDB.blobs.put({id: 'bad', csv: 42, settings: storeSettings, ts: 'text'});
// @ts-expect-error Current blobs choose CSV or live data, never both.
snapshotsDB.blobs.put({id: 'bad', csv: '', live: storeLivePayload, settings: storeSettings, ts: 'text'});
// @ts-expect-error Unknown persisted input cannot be written as current metadata.
snapshotsDB.meta.put(storeUnknown);
// @ts-expect-error Unknown persisted input cannot be written as a current blob.
snapshotsDB.blobs.put(storeUnknown);
// @ts-expect-error Unknown persisted input cannot be written as current cause tags.
snapshotsDB.causeTags.put(storeUnknown);
// @ts-expect-error Legacy metadata projections still require the exact known keys.
snapshotsDB.meta.bulkPut([{id: 'old', name: 'Old', createdAt: 'text', rowCount: 1, csvName: '', size: 0}]);
// @ts-expect-error Legacy blob projections still require the exact known keys.
snapshotsDB.blobs.bulkPut([{id: 'old', csv: '', settings: null, timestamp: 'text'}]);

const continuationLookup: Promise<GithubContinuationLookup> = loadGithubContinuation('target');
continuationLookup.then(result => {
  if (result.kind === 'valid') {
    const attachment: GithubContinuation = result.attachment;
    const saved: Promise<boolean> = saveGithubContinuation(attachment);
    snapshotsDB.githubContinuations.add({targetProjectId: attachment.target.projectId, attachment});
  }
});
const continuationRecords: Promise<unknown[]> = snapshotsDB.githubContinuations.where('targetProjectId').equals('target').toArray();
// @ts-expect-error Persisted records remain unknown until runtime validation.
const unvalidatedContinuation: Promise<StoredGithubContinuation[]> = continuationRecords;
// @ts-expect-error Unknown attachment input cannot cross the current write boundary.
snapshotsDB.githubContinuations.add({targetProjectId: 'target', attachment: storeUnknown});
// @ts-expect-error The lookup key is a Project identity, never a number.
snapshotsDB.githubContinuations.where('targetProjectId').equals(22);
