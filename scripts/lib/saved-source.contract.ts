// Compile-only calls exercise the actual saved-source implementations and their exchange.
const capturedLiveSource: CapturedLivePayload = captureLiveSnapshotPayload();
const capturedSourceSettings: SavedSettings = captureSnapshotSettings();
const capturedCsvSource: CapturedSnapshotBlob = { id: 'csv', ts: '2026-01-01T00:00:00Z', csv: 'Issue key\nA-1', settings: capturedSourceSettings };
const capturedLiveBlob: CapturedSnapshotBlob = { id: 'live', ts: '2026-01-01T00:00:00Z', live: capturedLiveSource, settings: capturedSourceSettings };
const savedSourceRaw: unknown = JSON.parse('{}');
const sourcePrepared = prepareStoredLivePayload(savedSourceRaw);
const sourceView: DatasetView = prepareSnapshotSettings(capturedSourceSettings).view;
if (sourcePrepared.ok) {
  const sourceRows: RawIssueRow[] = sourcePrepared.payload.rawRows;
  const sourceOutcome = commitDataset({ ...sourcePrepared.payload, causeTags: {key: sourcePrepared.payload.causeTagsKey, tags: sourcePrepared.payload.causeTags.tags, readIssue: sourcePrepared.payload.causeTags.dropped ? {dropped: sourcePrepared.payload.causeTags.dropped} : null}, liveActive: false, csvParseErrors: [], currentCsvText: null, currentCsvName: 'saved.snapshot', view: sourceView });
  if (!sourceOutcome.ok) { const sourceFailure: unknown = sourceOutcome.error; }
}
restoreLiveSnapshot(savedSourceRaw, 'live.snapshot', sourceView, true);
saveSnapshot('Checked view');
loadSnapshot('saved');
const sourceStash = captureDatasetStash();
restoreDatasetStash(sourceStash);
parseCSVFromText('Issue key\nA-1', 'source.csv', false, { view: sourceView });
persistCsv('Issue key\nA-1', 'source.csv', null);
const cachedSourcePresent: boolean = loadCachedCsv();
getCachedCsvMeta();
clearCachedCsv();
normalizeRows();
const projectSource = githubProjectToSnapshot(savedSourceRaw);
const repositorySource = githubRepositoryToSnapshot(savedSourceRaw);
const legacyProjectSource = githubProjectFromStored(savedSourceRaw);
const sourceCommitBase = { rawRows: capturedLiveSource.rawRows, columns: capturedLiveSource.columns, liveBoardConfig: null,
  liveActive: false, csvParseErrors: [], currentCsvText: null, currentCsvName: 'source.snapshot' };
commitDataset({ ...sourceCommitBase, githubProject: null }); // Jira
if (projectSource.githubProject) commitDataset({ ...sourceCommitBase, rawRows: projectSource.rawRows, githubProject: projectSource.githubProject });
if (legacyProjectSource) {
  commitDataset({ ...sourceCommitBase, githubProject: legacyProjectSource });
  const legacyPermissions: GithubProjectSource['ciPermissions'] = { checksMissing: [], actionsMissing: [], statusesMissing: null };
  const legacyMarker: GithubProjectSource = { ...legacyProjectSource, ciPermissions: legacyPermissions, legacyLabelDefaults: true };
  commitDataset({ ...sourceCommitBase, githubProject: legacyMarker });
}
if (repositorySource.githubRepository) commitDataset({ ...sourceCommitBase, rawRows: repositorySource.rawRows, githubProject: null, githubRepository: repositorySource.githubRepository });
const liveSourceResult: Promise<boolean> = saveSnapshot('Saved');
const normalizedSourceRow: NormalizedIssue|undefined = state.rows[0];
// @ts-expect-error A captured blob chooses CSV or live payload, never both.
const invalidBothSources: CapturedSnapshotBlob = { ...capturedCsvSource, live: capturedLiveSource };
// @ts-expect-error A saved CSV is text.
const invalidSourceCsv: CapturedSnapshotBlob = { id: 'bad', ts: 'text', csv: 42, settings: capturedSourceSettings };
// @ts-expect-error Stored timestamps remain text, never Date objects.
const invalidSourceTimestamp: CapturedSnapshotBlob = { ...capturedLiveBlob, ts: new Date() };
// @ts-expect-error Unknown persisted rows have not passed the common row guard.
commitDataset({ ...sourceCommitBase, githubProject: null, rawRows: [savedSourceRaw] });
// @ts-expect-error The actual CSV consumer requires text.
parseCSVFromText(42, 'bad.csv', false);
// @ts-expect-error Saved filter arrays cannot replace live Sets.
state.filters = capturedSourceSettings.filters;
if (legacyProjectSource) {
  // @ts-expect-error Project identity is text.
  commitDataset({ ...sourceCommitBase, githubProject: { ...legacyProjectSource, id: 42 } });
  // @ts-expect-error Project numbers are numeric.
  commitDataset({ ...sourceCommitBase, githubProject: { ...legacyProjectSource, number: '1' } });
}
if (repositorySource.githubRepository) {
  // @ts-expect-error Repository identity is text.
  commitDataset({ ...sourceCommitBase, githubProject: null, githubRepository: { ...repositorySource.githubRepository, id: 42 } });
  // @ts-expect-error Installation identity is numeric.
  commitDataset({ ...sourceCommitBase, githubProject: null, githubRepository: { ...repositorySource.githubRepository, installationId: '1' } });
}

const combinedRepositoryRead = githubRepositoriesToSnapshot(savedSourceRaw);
if (combinedRepositoryRead.githubRepository) {
  const combinedSource: GithubRepositoriesSource = combinedRepositoryRead.githubRepository;
  const repositoryUnion: GithubRepositorySource = combinedSource;
  const members: GithubSingleRepositorySource[] = githubRepositoryMembers(repositoryUnion);
  const selectedCount: number = combinedSource.repositoryCount;
  const limitedSource: GithubRepositoriesSource = { ...combinedSource,
    ciPermissions: { unreadable: 'repository-budget-stopped' }, qualityLimits: [{ repositoryId: members[0].id,
      reason: 'request-cap', stages: ['permissions', 'ci'], reset: null, retryAfterSeconds: null }] };
  const optionalLimits: GithubRepositoryQualityLimit[]|undefined = limitedSource.qualityLimits;
  // @ts-expect-error The unavailable permission envelope carries a fixed string value.
  const invalidStoppedPermissions: GithubRepositoriesSource = { ...limitedSource, ciPermissions: { unreadable: 42 } };
  // @ts-expect-error Limit reasons are the native fixed wire values.
  const invalidLimitReason: GithubRepositoryQualityLimit = { ...limitedSource.qualityLimits![0], reason: 'future' };
  // @ts-expect-error Only the four optional stages are accepted.
  const invalidLimitStage: GithubRepositoryQualityLimit = { ...limitedSource.qualityLimits![0], stages: ['issues'] };
  // @ts-expect-error Retry metadata remains numeric or null.
  const invalidLimitRetry: GithubRepositoryQualityLimit = { ...limitedSource.qualityLimits![0], retryAfterSeconds: '30' };
  // @ts-expect-error Reset metadata remains an instant string or null.
  const invalidLimitReset: GithubRepositoryQualityLimit = { ...limitedSource.qualityLimits![0], reset: 123 };
  // @ts-expect-error Each limit requires the selected repository ID.
  const invalidLimitId: GithubRepositoryQualityLimit = { ...limitedSource.qualityLimits![0], repositoryId: 42 };
  commitDataset({ ...sourceCommitBase, githubProject: null, githubRepository: combinedSource });
  const combinedCapture: CapturedLivePayload = { ...capturedLiveSource, githubProject: null, githubRepository: combinedSource };
  // @ts-expect-error The aggregate discriminator is fixed.
  const invalidCombinedKind: GithubRepositoriesSource = { ...combinedSource, kind: 'repository' };
  // @ts-expect-error Members retain the single repository identity contract.
  const invalidCombinedId: GithubRepositoriesSource = { ...combinedSource, repositories: [{ ...members[0], id: 42 }] };
  // @ts-expect-error An aggregate cannot be nested as a member.
  const invalidNestedMember: GithubRepositoriesSource = { ...combinedSource, repositories: [combinedSource] };
  // @ts-expect-error Membership count remains numeric.
  const invalidCombinedCount: GithubRepositoriesSource = { ...combinedSource, repositoryCount: '3' };
  const { repositoryCount: omittedCount, ...withoutCount } = combinedSource;
  // @ts-expect-error Persisted membership must retain its independent count.
  const invalidMissingCount: GithubRepositoriesSource = withoutCount;
}

const continuationRecord = githubContinuationFrom(savedSourceRaw);
if (continuationRecord.valid) {
  const attachment: GithubContinuation = continuationRecord.value;
  const continuedSource: GithubProjectConversion = githubProjectToSnapshot(savedSourceRaw, attachment);
  const composedSource = githubContinuationCompose(savedSourceRaw, attachment);
  const sourceBoundary: string = attachment.boundaryAt;
  const sourceInventory: number = attachment.source.inventory.readCount;
  if (composedSource.valid) {
    const retainedTarget: GithubContinuationTarget = composedSource.targetEvidence;
    const nativeIssueIdentity: string = retainedTarget.items[0].issue.id;
  } else {
    const compositionFailure: string = composedSource.reason;
  }
  if (continuedSource.githubProject?.continuation) {
    const retainedAttachment: GithubContinuation = continuedSource.githubProject.continuation.attachment;
    const retainedEvidence: GithubContinuationTarget = continuedSource.githubProject.continuation.targetEvidence;
  }
  // @ts-expect-error A validated attachment has one fixed format discriminator.
  const invalidContinuationFormat: GithubContinuation = { ...attachment, format: 'other' };
  // @ts-expect-error A validated boundary remains a native instant string, never a Date.
  const invalidContinuationBoundary: GithubContinuation = { ...attachment, boundaryAt: new Date() };
} else {
  const continuationFailure: string = continuationRecord.reason;
}
const projectedContinuation: GithubContinuationTarget|null = githubContinuationTargetEvidence(savedSourceRaw);

if (projectedContinuation) {
  const retainedNativeIssue = projectedContinuation.items[0].issue;
  const retainedNativeCreated: string|null = retainedNativeIssue.createdAt;
  const retainedNativeState: string|null = retainedNativeIssue.state;
  const retainedNativeReason: string|null = retainedNativeIssue.stateReason;
  const retainedNativeClosed: string|null = retainedNativeIssue.closedAt;
  // @ts-expect-error Retained native state cannot contain an arbitrary object.
  const invalidRetainedState: typeof retainedNativeIssue = { ...retainedNativeIssue, state: {} };
  // @ts-expect-error Retained native close reason cannot contain an arbitrary array.
  const invalidRetainedReason: typeof retainedNativeIssue = { ...retainedNativeIssue, stateReason: [] };
  // @ts-expect-error Retained native closure time cannot contain an arbitrary object.
  const invalidRetainedClosed: typeof retainedNativeIssue = { ...retainedNativeIssue, closedAt: {} };
}

const storedContinuationEvidence: GithubContinuationTarget|null = githubContinuationEvidenceFromStored(savedSourceRaw);
const storedContinuationProject = githubProjectFromStored(savedSourceRaw);
if (storedContinuationProject?.continuation) {
  const frozenContinuation: GithubContinuationEvidence = storedContinuationProject.continuation;
  const storedNativeState: string|null = frozenContinuation.targetEvidence.items[0].issue.state;
}
