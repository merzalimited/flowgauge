// GitHub source conversion and stored provenance validation, checked at the actual implementations.
/**
 * @typedef {NonNullable<ReturnType<typeof githubProjectFromStored>>} GithubProjectSource
 * @typedef {Record<(typeof GITHUB_LEGACY_HISTORY_COUNTS)[number], number> & {unreadableRevertRefs?: number, revertRefsCapped?: number}} GithubProjectHistory
 * @typedef {{id: string, number: number, createdAt: string, readyAt: string|null,
 *   firstResponseAt: string|null, returnedToDraft: boolean, mergedAt: string|null,
 *   evidence: 'read'|'draft-history-capped'|'draft-history-unreadable'|'reviews-capped'|'author-unknown',
 *   reviewRounds?: GithubReviewRounds}
 *   & ({state: 'OPEN', closedAt: null}|{state: 'CLOSED'|'MERGED', closedAt: string})} GithubEngineeringPull
 * @typedef {{kind: 'counted', rounds: number}|{kind: 'unknown', reason: 'reviews-capped'|'author-unknown'}} GithubReviewRounds
 * @typedef {{number: number, mergedAt: string, committedAt: string[]}
 *   & ({trace: 'traced', deployedAt: string, commits: 'read'|'capped'|'unreadable'|'not-read'}
 *   |{trace: 'awaiting'|'untraced'|'outside-history'|'statuses-capped', deployedAt: null, commits: null})} GithubChangeMerge
 * @typedef {{succeededAt: string|null, statusesCapped: boolean}} GithubProductionDeployment
 * @typedef {{status: 'read', readAt: string, deployments: {read: number, capped: boolean, oldestCreatedAt: string|null, production: number, statusesCapped: number},
 *   pulls: {read: number, capped: boolean, oldestCreatedAt: string|null}, merges: GithubChangeMerge[],
 *   productionDeployments?: GithubProductionDeployment[]}
 *   |{status: 'unavailable', reason: 'permission'|'access'|'read-failed'|'request-cap'|'budget', reset: string|null, deploymentsMissing: string[]}} GithubEngineeringChanges
 * @typedef {{readAt: string, reviews: {status: 'read', capped: boolean, oldestCreatedAt: string|null, pullRequests: GithubEngineeringPull[]}
 *   |{status: 'unavailable', reason: 'access'|'read-failed'|'request-cap'|'budget', reset: string|null},
 *   changes?: GithubEngineeringChanges}} GithubEngineeringFlow
 * @typedef {{id: string, nameWithOwner: string, engineeringFlow?: GithubEngineeringFlow}} GithubProjectRepository
 * @typedef {{id: string, nameWithOwner: string, readAt?: string, engineeringFlow?: GithubEngineeringFlow}} GithubEngineeringMember
 * @typedef {NonNullable<ReturnType<typeof githubRepositoryToSnapshot>['githubRepository']> & {engineeringFlow?: GithubEngineeringFlow}} GithubSingleRepositorySource
 * @typedef {{repositoryId: string, reason: 'request-cap'|'reserve'|'rate-limit'|'budget-unreadable',
 *   stages: ('permissions'|'merged-pulls'|'pull-details'|'ci')[], reset: string|null, retryAfterSeconds: number|null}} GithubRepositoryQualityLimit
 * @typedef {{kind: 'repositories', repositories: GithubSingleRepositorySource[], repositoryCount: number, readAt: string, issueCount: number,
 *   ciPermissions: GithubSingleRepositorySource['ciPermissions'], ciBudgetReset: string|null, qualityLimits?: GithubRepositoryQualityLimit[]}} GithubRepositoriesSource
 * @typedef {GithubSingleRepositorySource|GithubRepositoriesSource} GithubRepositorySource
 * @typedef {{id: string, number: number, repository: string, mergedAt: string|null,
 *   review: {kind: 'recorded'|'line', rounds: number}|{kind: 'missing'|'invalid'},
 *   reverts?: GithubRevertRecord[]|null, revertsCapped?: boolean, ci?: GithubCiVerdict|{kind: 'outsidewindow', readAt: string}|null}} GithubReviewRecord
 * @typedef {{id: string, number: number, repository: string, mergedAt: string}} GithubRevertRecord
 * @typedef {{kind: 'counted', failedHeads: number, green: boolean}|{kind: 'budgetexhausted', reset: string}|
 *   {kind: 'incomplete', unplaceable?: true}|
 *   {kind: 'nochecks'|'forcepushednoactions'|'forcepushedotherreporter'|'capped'|'unreadable'|'notread'}} GithubCiVerdict
 * @typedef {{closingPrMergedAt: string|null, closingPrReviews: GithubReviewRecord[]|null,
 *   closingPrsUnreadable: boolean, closingPrsCapped: boolean}} GithubQualityMetadata
 * @typedef {{ids: Map<string, Record<string, unknown>>, names: Map<string, string>}} GithubReviewIdentities
 * @typedef {{mergedAt: string|null, capped: boolean, reviews: GithubReviewRecord[]}} GithubClosingPrs
 * @typedef {{from: string, to: string, at: string}} GithubStatusMove
 * @typedef {{id: string, name: string, options: {id: string, name: string}[]}} GithubContinuationField
 * @typedef {{id: string, projectId: string, createdAt: string, previousStatus: string, status: string, wasAutomated: boolean}} GithubContinuationStatusEvent
 * @typedef {{id: string, projectId: string, kind: 'added'|'removed', createdAt: string}} GithubContinuationMembershipEvent
 * @typedef {{id: string, number: number, repositoryId: string, createdAt: string, state: string, stateReason: string|null,
 *   closedAt: string|null, statusEvents: GithubContinuationStatusEvent[], membershipEvents: GithubContinuationMembershipEvent[]}} GithubContinuationIssue
 * @typedef {{id: string, createdAt: string, isArchived: boolean, status: string|null, issue: GithubContinuationIssue,
 *   coverage: {totalCount: number, readCount: number, retainedCount: number, complete: true}}} GithubContinuationItem
 * @typedef {{projectId: string, ownerKind: 'user'|'organization', owner: string, number: number, title: string,
 *   statusField: GithubContinuationField, inventory: {totalCount: number, readCount: number, excludedCount: number, complete: true},
 *   items: GithubContinuationItem[]}} GithubContinuationProject
 * @typedef {{format: 'flowgauge-github-continuation', version: 1, boundaryAt: string, capturedAt: string,
 *   source: GithubContinuationProject, target: GithubContinuationProject}} GithubContinuation
 * @typedef {{id: string, createdAt: string, isArchived: boolean, status: string|null, renamedTail: boolean, unrecordedStatus: boolean,
 *   issue: {id: string, number: number, repositoryId: string, createdAt: string|null, state: string|null, stateReason: string|null, closedAt: string|null,
 *   statusEvents: {createdAt: string, previousStatus: string, status: string, wasAutomated: boolean}[], membershipEvents: GithubMembershipEvent[]}}} GithubContinuationTargetItem
 * @typedef {{projectId: string, owner: string, number: number, statusField: GithubContinuationField,
 *   items: GithubContinuationTargetItem[]}} GithubContinuationTarget
 * @typedef {{attachment: GithubContinuation, targetEvidence: GithubContinuationTarget}} GithubContinuationEvidence
 * @typedef {Omit<GithubProjectSource, 'ciPermissions'|'ciBudgetReset'|'mergedNotRead'> & ({ciPermissions: NonNullable<ReturnType<typeof githubCiPermissionsFrom>>,
 *   ciBudgetReset: string|null, mergedNotRead?: undefined}|{mergedNotRead: true, ciPermissions?: undefined, ciBudgetReset?: undefined})} GithubCurrentProjectSource
 * @typedef {{outcome: string, reason: string, rawRows: RawIssueRow[], columns: string[], githubProject: GithubCurrentProjectSource|null}} GithubProjectConversion
 * @typedef {{createdAt: string, kind: 'added'|'removed'}} GithubMembershipEvent
 * @typedef {{id: string, kind: 'added'|'removed', createdAt: string, labelId: string, name: string}} GithubLabelEvent
 */


// ── GITHUB PROJECT → TRANSITION ROWS ─────────────────────────────────────────
// The one conversion from the desktop Project read (GithubProjectRead in src-tauri/src/github/project.rs,
// github_project_fetch in src-tauri/src/github/commands.rs) into the long-format transition CSV
// shape normalizeRows() already consumes (the jiraIssueToCsvRow template) — never a second parser.
// Pure: no DOM, no `state`, no await, so the whole source policy is testable on its own and the
// load lifecycle around it owns the effects.
//
// The read is UNTRUSTED. A structurally broken envelope FAILS the conversion ('invalid') rather
// than being quietly counted as an exclusion, because a shape we cannot read is not evidence
// about the board. Field-level gaps are different: they stay unavailable and are COUNTED with
// what they cost.
//
// A native card's timeline uses this Project's Status moves, never its labels. A continuation
// replaces copied setup with validated original history and genuine later replacement moves
// before the same githubStatusTransitions conversion. What this never emits: Status Category,
// Status Category Changed, a transition author
// (no transition actor is requested), or [CHART] Time in Status.
const GITHUB_TRANSITION_COLUMNS = [
  'Status Transition.from', 'Status Transition.to', 'Status Transition.date', 'Status Transition.authorDisplayName',
];
const GITHUB_READ_COLUMNS = [
  'Issue key', 'Summary', 'Issue Type', 'Status', 'Resolution', 'Created', 'Resolved', 'Updated', 'Labels', 'Parent key',
  ...GITHUB_TRANSITION_COLUMNS,
];
// What the Status history could and could not say, counted at adapter time because the cards
// behind some of them (and every foreign move) leave no trace in the rows. foreignProjectEvents
// is the read's own total. A Project stored before revert evidence was read has the legacy
// counts alone.
const GITHUB_LEGACY_HISTORY_COUNTS = /** @type {const} */ ([
  'withHistory', 'addTimeStatusOnly', 'neverPlaced', 'addedClosed', 'rejoined', 'rejoinedWithoutRemoval',
  'statusCleared', 'renamedTail', 'statusUnrecorded', 'automatedMoves', 'foreignProjectEvents', 'unreadableClosingPrs', 'closingPrsCapped',
]);
/** @type {readonly (keyof GithubProjectHistory)[]} */
const GITHUB_HISTORY_COUNTS = [...GITHUB_LEGACY_HISTORY_COUNTS, 'unreadableRevertRefs', 'revertRefsCapped'];
/** @type {readonly unknown[]} */
const GITHUB_ISSUE_STATES = ['OPEN', 'CLOSED'];
/** @type {readonly unknown[]} */
const GITHUB_STATE_REASONS = ['COMPLETED', 'NOT_PLANNED', 'REOPENED', 'DUPLICATE'];
// GitHub issues are the delivery unit; every other content class is excluded and counted
// with its reason. EXCLUSIVE and first-match-wins, so an item that could answer to two (a
// redacted card that still names PullRequest content) is counted once, in the higher class.
const GITHUB_EXCLUSION_CLASSES = [
  { kind: 'redacted', reason: 'inaccessible' },
  { kind: 'pullRequests', reason: 'not the issue delivery unit' },
  { kind: 'drafts', reason: 'not a repository issue' },
  { kind: 'unsupported', reason: 'unrecognised content' },
];
// What an unavailable field costs, named per field — the disclosure that keeps a gap from
// reading as a zero. Ordered; emitted only for the fields something is actually missing from.
const GITHUB_MISSING_FIELDS = new Map([
  ['Created', 'Lead Time, Aging and work in progress need a created date.'],
  ['Resolved', 'Throughput, Lead Time and the forecasts need a closed date.'],
  ['Updated', 'How recent this data is cannot be judged without an updated date.'],
  ['Status', 'An item in no column is left out of work in progress and Aging.'],
  // Not noted by the converter (the rows count unplaced items); kept so an earlier build's stored Project restores.
  ['Issue Type', 'The breakdown by type cannot place these items.'],
  ['State', 'An item whose open/closed state is unreadable is never counted as delivered.'],
  ['Resolution', 'A closed item with no readable close reason counts as not delivered if it has a wontfix or invalid label; otherwise it counts as neither delivered nor not delivered.'],
]);

/** @param {unknown} v @returns {v is string} */
const githubIsId = v => typeof v === 'string' && v.trim() !== '';
/** @param {unknown} n @returns {n is number} */
const githubIsCount = n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
// A review record written before revert and CI evidence was read has the legacy keys alone; one
// written since carries all of `reverts`, `revertsCapped` and `ci`, never some of them.
const githubReviewKeys = ['id', 'number', 'repository', 'mergedAt', 'review'];
const githubEvidenceReviewKeys = [...githubReviewKeys, 'reverts', 'revertsCapped', 'ci'];
/** @type {readonly unknown[]} */
const githubReviewKinds = ['recorded', 'line', 'missing', 'invalid'];
/** @param {Record<string, unknown>} a @param {Record<string, unknown>} b */
const githubSameReviewRecord = (a, b) => {
  /** @type {Record<string, unknown>} */
  const aReview = Object(a.review);
  /** @type {Record<string, unknown>} */
  const bReview = Object(b.review);
  return a.id === b.id && a.number === b.number
  && a.repository === b.repository && a.mergedAt === b.mergedAt
  && aReview.kind === bReview.kind && aReview.rounds === bReview.rounds
  && Object.hasOwn(a, 'ci') === Object.hasOwn(b, 'ci') && a.revertsCapped === b.revertsCapped
  && JSON.stringify(a.reverts) === JSON.stringify(b.reverts) && JSON.stringify(a.ci) === JSON.stringify(b.ci);
};
/** @param {unknown} v @returns {v is string} */
const githubIsRepository = v => typeof v === 'string' && /^[^\s/#]+\/[^\s/#]+$/.test(v);
/** @param {unknown} value @param {readonly string[]} keys @returns {boolean} */
const githubHasExactKeys = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// Each CI verdict kind the read sends, with the fields it carries beside `kind`. A Map, so a kind
// named `__proto__` or `constructor` misses.
const GITHUB_CI_KINDS = new Map([
  ['counted', ['failedHeads', 'green']], ['nochecks', []], ['incomplete', []], ['forcepushednoactions', []],
  ['forcepushedotherreporter', []], ['capped', []], ['unreadable', []], ['budgetexhausted', ['reset']],
]);
// The instant GitHub's REST budget comes back, in the one shape Rust writes it.
/** @param {unknown} v @returns {v is string} */
const githubIsResetInstant = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) && githubIsInstant(v);
// `allowNotRead` admits the marker of a read whose CI results are still to come, on a repository or on a
// Project that carries its CI evidence; a batch of results never carries it.
/** @param {unknown} input @param {boolean} [allowNotRead] @returns {input is GithubCiVerdict} */
function githubCiValid(input, allowNotRead = false) {
  /** @type {Record<string, unknown>} */
  const ci = Object(input);
  if (allowNotRead && ci.kind === 'notread') return githubHasExactKeys(input, ['kind']);
  const fields = input && typeof input === 'object' ? GITHUB_CI_KINDS.get(typeof ci.kind === 'string' ? ci.kind : '') : undefined;
  // An incomplete verdict optionally says a re-run after the merge could not be placed; only `true` is that.
  const unplaceable = ci.kind === 'incomplete' && Object.hasOwn(ci, 'unplaceable');
  if (!fields || !githubHasExactKeys(input, ['kind', ...fields, ...(unplaceable ? ['unplaceable'] : [])])) return false;
  if (unplaceable) return ci.unplaceable === true;
  // No failed commit and no pass is not a counted verdict.
  if (ci.kind === 'counted') return githubIsCount(ci.failedHeads) && typeof ci.green === 'boolean' && (ci.failedHeads > 0 || ci.green);
  return ci.kind !== 'budgetexhausted' || githubIsResetInstant(ci.reset);
}

// A merged pull request's reverts: each one merged, named once. null (GitHub refused a
// reference) is the caller's to allow.
/** @param {unknown} reverts @returns {reverts is GithubRevertRecord[]} */
function githubRevertsValid(reverts) {
  if (!Array.isArray(reverts)) return false;
  const ids = new Set();
  for (const rawRevert of /** @type {unknown[]} */ (reverts)) {
    /** @type {Record<string, unknown>} */
    const revert = Object(rawRevert);
    if (!githubHasExactKeys(rawRevert, ['id', 'number', 'repository', 'mergedAt'])
      || !githubIsId(revert.id) || ids.has(revert.id) || !githubIsCount(revert.number) || revert.number <= 0
      || !githubIsRepository(revert.repository) || !githubIsInstant(revert.mergedAt)) return false;
    ids.add(revert.id);
  }
  return true;
}

// Revert and CI evidence on one record: an unmerged pull request has nothing to revert, no
// references to cap and no verdict; a merged one's reverts are null when GitHub refused a
// reference, `revertsCapped` says its references ran past the read, and its verdict is null
// when the checks grant is withheld.
/** @param {Record<string, unknown>} record @param {boolean} allowNotRead @returns {boolean} */
function githubReviewEvidenceValid(record, allowNotRead) {
  if (typeof record.revertsCapped !== 'boolean') return false;
  if (record.mergedAt === null) {
    return Array.isArray(record.reverts) && record.reverts.length === 0 && !record.revertsCapped && record.ci === null;
  }
  if (record.reverts !== null && !githubRevertsValid(record.reverts)) return false;
  // A Snapshot keeps the load's window. The marker is never a verdict in a later result batch.
  /** @type {Record<string, unknown>} */
  const ci = Object(record.ci);
  if (ci.kind === 'outsidewindow') {
    if (!githubHasExactKeys(record.ci, ['kind', 'readAt']) || !githubEngineeringInstant(ci.readAt)
      || !githubBlockedInstantValid(record.mergedAt)) return false;
    const age = Date.parse(ci.readAt) - Date.parse(record.mergedAt);
    return age < 0 || age > 30 * 86_400_000;
  }
  return record.ci === null || githubCiValid(record.ci, allowNotRead);
}

// `evidenceAllowed` false admits legacy records only, for a Project stored before the evidence was read.
/** @param {unknown} records @param {GithubReviewIdentities} identities @param {boolean} evidenceAllowed @param {boolean} [allowNotRead] @returns {records is GithubReviewRecord[]} */
function githubReviewRecordsValid(records, identities, evidenceAllowed, allowNotRead = false) {
  if (!Array.isArray(records) || records.length > 10) return false;
  const ownIds = new Set();
  const ownNames = new Set();
  for (const storedRecord of /** @type {unknown[]} */ (records)) {
    /** @type {Record<string, unknown>} */
    const record = Object(storedRecord);
    const carries = !!storedRecord && typeof storedRecord === 'object' && (Object.hasOwn(record, 'reverts') || Object.hasOwn(record, 'ci'));
    if ((carries && !evidenceAllowed) || !githubHasExactKeys(storedRecord, carries ? githubEvidenceReviewKeys : githubReviewKeys)
      || !githubIsId(record.id) || !githubIsCount(record.number) || record.number <= 0
      || !githubIsRepository(record.repository)
      || (record.mergedAt !== null && !githubIsInstant(record.mergedAt))
      || (carries && !githubReviewEvidenceValid(record, allowNotRead))) return false;
    /** @type {Record<string, unknown>} */
    const evidence = Object(record.review);
    if (!record.review || typeof record.review !== 'object' || Array.isArray(evidence)
      || !githubReviewKinds.includes(evidence.kind)) return false;
    const keys = Object.keys(evidence);
    // A six- or nine-field review line records reviewer passes, at least one; the open line `rounds=<n>` records
    // send-backs, where 0 is a real count.
    const counted = evidence.kind === 'recorded' || evidence.kind === 'line';
    if (counted
      ? keys.length !== 2 || !keys.includes('kind') || !keys.includes('rounds')
        || !githubIsCount(evidence.rounds) || (evidence.kind === 'recorded' && evidence.rounds < 1)
      : keys.length !== 1 || keys[0] !== 'kind') return false;
    const name = `${record.repository}#${record.number}`;
    if (ownIds.has(record.id) || ownNames.has(name)) return false;
    ownIds.add(record.id);
    ownNames.add(name);
    const priorById = identities.ids.get(record.id);
    const priorByName = identities.names.get(name);
    if ((priorById && !githubSameReviewRecord(priorById, record))
      || (priorByName && priorByName !== record.id)) return false;
    identities.ids.set(record.id, record);
    identities.names.set(name, record.id);
  }
  return true;
}

/** @param {unknown} input @param {GithubReviewIdentities} identities @param {boolean} [allowNotRead] @param {boolean} [evidenceAllowed] @returns {input is GithubClosingPrs|null} */
function githubClosingPrsValid(input, identities, allowNotRead = false, evidenceAllowed = true) {
  /** @type {Record<string, unknown>} */
  const prs = Object(input);
  return input === null || (!!input && typeof input === 'object'
    && (prs.mergedAt === null || githubIsInstant(prs.mergedAt))
    && typeof prs.capped === 'boolean'
    && githubReviewRecordsValid(prs.reviews, identities, evidenceAllowed, allowNotRead)
    && githubReviewMergeMatches(prs.reviews, prs.mergedAt));
}

/** @param {readonly GithubReviewRecord[]} records @param {unknown} mergedAt */
function githubReviewMergeMatches(records, mergedAt) {
  const merges = records.map(record => record.mergedAt).filter((at) => at !== null);
  return (merges.length ? merges.reduce((a, b) => a < b ? a : b) : null) === mergedAt;
}

// GitHub answers in RFC 3339. Pin that shape rather than accepting anything Date can chew on,
// so this adapter's "missing or invalid" count and the cell it emits can never disagree.
const GITHUB_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
/** @param {unknown} v @returns {v is string} */
function githubIsInstant(v) {
  if (typeof v !== 'string') return false;
  const m = GITHUB_INSTANT_RE.exec(v);
  if (!m) return false;
  // A day that is not in its month is unreadable, NOT a nearby date: Date.parse rolls
  // 2026-02-31 forward to 3 March (and parseJiraDate's native parsing inherits that), which would
  // move an item's whole Lead Time. Same refusal the CSV _mkLocalDate round-trip makes.
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const roll = new Date(Date.UTC(y, mo - 1, d));
  return roll.getUTCFullYear() === y && roll.getUTCMonth() === mo - 1 && roll.getUTCDate() === d
    && Number.isFinite(Date.parse(v));
}

// Which excluded class this item falls in, or null when it is a supported issue. Supported
// means BOTH the item type and the content type say issue: an issue carried by an item type we
// do not know is unrecognised, not quietly an issue.
/** @param {Record<string, unknown>} item */
function githubExclusionKind(item) {
  if (item.itemType === 'REDACTED' || item.contentType == null) return 'redacted';
  if (item.contentType === 'PullRequest') return 'pullRequests';
  if (item.contentType === 'DraftIssue') return 'drafts';
  if (item.contentType === 'Issue' && item.itemType === 'ISSUE') return null;
  return 'unsupported';
}

// One card's Status timeline on this Project → { transitions: [{ from, to, at }] in time order,
// kind, rejoined, rejoinedWithoutRemoval, statusCleared }. `item.createdAt` (A) is when the card
// joined; `statusEvents` are this Project's moves only (Rust drops every other Project's),
// stable-sorted by time so a tie keeps the timeline's own order, never an id's. A card is not
// born in a Status the way a Jira issue is, so its opening is placed from evidence, never
// assumed:
//   • a current Status GitHub has no record of reaching ('statusUnrecorded', flagged by the
//     read) has no timeline: its recorded moves end elsewhere, so none of them is trusted.
//   • no move and no Status is 'neverPlaced'. CLOSED before it joined is 'addedClosed' with
//     no timeline unless a move predates A: later placement cannot establish commitment.
//   • no move otherwise means it opened in its Status at A ('addTimeStatusOnly').
//   • a first move that starts blank IS the opening (GitHub records the add that way); any other
//     first move opens the card in that move's previous Status at A.
//   • a first move before A means the card left and rejoined: the opening is stamped at that first
//     move, and its time off the Project is untracked (githubRejoinedTimeline).
// A later blank-previous move is a plain move (a restore), never a new commitment.
/** @param {{createdAt: string, status: string|null|undefined, unrecordedStatus: boolean, issue: {state: unknown, closedAt: unknown, statusEvents: {createdAt: string, previousStatus: string, status: string, wasAutomated: boolean}[], membershipEvents: GithubMembershipEvent[]}}} item */
function githubStatusTransitions(item) {
  const issue = item.issue;
  const status = item.status == null ? '' : item.status.trim();
  const joined = Date.parse(item.createdAt);
  const events = issue.statusEvents.slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const none = { rejoined: false, rejoinedWithoutRemoval: false, statusCleared: false };
  if (item.unrecordedStatus) return { transitions: [], kind: 'statusUnrecorded', ...none };
  if (events.length === 0 && !status) return { transitions: [], kind: 'neverPlaced', ...none };
  if (issue.state === 'CLOSED' && githubIsInstant(issue.closedAt) && Date.parse(issue.closedAt) < joined
    && (events.length === 0 || Date.parse(events[0].createdAt) >= joined)) {
    return { transitions: [], kind: 'addedClosed', ...none };
  }
  if (events.length === 0) {
    return { transitions: [{ from: '', to: status, at: item.createdAt }], kind: 'addTimeStatusOnly', ...none };
  }
  const rejoined = Date.parse(events[0].createdAt) < joined;
  const statusCleared = events.slice(1).some(e => e.previousStatus === '');
  const transitions = events.map(e => ({ from: e.previousStatus, to: e.status, at: e.createdAt }));
  if (events[0].previousStatus !== '') {
    transitions.unshift({ from: '', to: events[0].previousStatus, at: rejoined ? events[0].createdAt : item.createdAt });
  }
  if (!rejoined) return { transitions, kind: 'withHistory', rejoined, rejoinedWithoutRemoval: false, statusCleared };
  const timeline = githubRejoinedTimeline(transitions, issue.membershipEvents, item.createdAt, status);
  return { transitions: timeline.transitions, kind: 'withHistory', rejoined, rejoinedWithoutRemoval: timeline.withoutRemoval, statusCleared };
}

// A rejoined card's timeline with every span off this Project held in no Status. Its own
// removals up to A, its adds before A, and A itself as the current join, are merged with its
// moves; at one instant a removal precedes an add it ends the stay before (it ends the stay
// before that add), an add precedes the moves it opens, and a removal follows the moves it ends.
// A removal closes the Status held then (S → ''), and ends nothing before the timeline opens.
// The add after it re-enters ('' → P) in the Status the first move of its stay leaves, or, in the
// stay that runs to now, the Status the card holds. An add with no removal on record since the
// stay began closes that stay at its last move, or at its start if it had none: `withoutRemoval`,
// disclosed.
/** @param {GithubStatusMove[]} transitions @param {GithubMembershipEvent[]} membershipEvents @param {string} joinedAt @param {string} status */
function githubRejoinedTimeline(transitions, membershipEvents, joinedAt, status) {
  /** @param {string} at */
  const ms = at => Date.parse(at);
  const joined = ms(joinedAt);
  const membership = membershipEvents
    .filter(m => (m.kind === 'removed' ? ms(m.createdAt) <= joined : ms(m.createdAt) < joined))
    .map(m => ({ kind: m.kind, at: m.createdAt }));
  membership.push({ kind: 'added', at: joinedAt });
  const addInstants = new Set(membership.filter(m => m.kind === 'added').map(m => ms(m.at)));
  const rank = { added: 0, move: 1, removed: 2 };
  /** @param {{kind: 'added'|'removed'|'move', at: string}} e */
  const order = e => (e.kind === 'removed' && addInstants.has(ms(e.at)) ? -1 : rank[e.kind]);
  /** @type {({kind: 'move', at: string, move: GithubStatusMove}|{kind: 'added'|'removed', at: string})[]} */
  const entries = [...transitions.map(t => ({ kind: /** @type {const} */ ('move'), at: t.at, move: t })), ...membership]
    .sort((a, b) => ms(a.at) - ms(b.at) || order(a) - order(b));
  /** @type {GithubStatusMove[]} */
  const out = [];
  let held = '';
  let off = false;
  let withoutRemoval = false;
  /** @type {string|null} */
  let stayStart = null;
  /** @type {string|null} */
  let lastMoveAt = null;
  entries.forEach((e, i) => {
    if (e.kind === 'move') {
      out.push(e.move);
      held = e.move.to;
      lastMoveAt = e.at;
    } else if (!out.length) {
      return;
    } else if (e.kind === 'removed') {
      if (held) out.push({ from: held, to: '', at: e.at });
      held = '';
      off = true;
    } else {
      if (!off) {
        withoutRemoval = true;
        if (held) out.push({ from: held, to: '', at: /** @type {string} */ (lastMoveAt || stayStart) });
        held = '';
      }
      stayStart = e.at;
      lastMoveAt = null;
      off = false;
      const next = entries.slice(i + 1).find(n => n.kind !== 'added');
      const reentry = next ? (next.kind === 'move' ? next.move.from : '') : status;
      if (reentry) {
        out.push({ from: '', to: reentry, at: e.at });
        held = reentry;
      }
    }
  });
  return { transitions: out, withoutRemoval };
}
/** @param {unknown} value @returns {value is string} */
function githubBlockedInstantValid(value) {
  if (!githubIsInstant(value)) return false;
  const clock = /** @type {RegExpExecArray} */ (/T(\d{2}):(\d{2}):(\d{2})/.exec(value));
  return +clock[1] < 24 && +clock[2] < 60 && +clock[3] < 60;
}
/** @param {unknown} events @returns {events is GithubLabelEvent[]} */
function githubLabelEventsValid(events) {
  if (!Array.isArray(events)) return false;
  const ids = new Set();
  return (/** @type {unknown[]} */ (events)).every(value => {
    /** @type {Record<string, unknown>} */
    const e = Object(value);
    if (!value || typeof value !== 'object' || Object.keys(e).some(k => !['id', 'kind', 'createdAt', 'labelId', 'name'].includes(k))
      || !githubIsId(e.id) || ids.has(e.id)
      || (e.kind !== 'added' && e.kind !== 'removed') || !githubBlockedInstantValid(e.createdAt)
      || !githubIsId(e.labelId) || !githubIsId(e.name)) return false;
    ids.add(e.id);
    return true;
  });
}

/** @param {unknown} value @returns {value is string} */
const githubContinuationInstant = value => githubIsResetInstant(value) && githubBlockedInstantValid(value);

// Continuation evidence is owner-supplied. Rebuild only known fields; no raw envelope travels into provenance.
/** @param {unknown} input @returns {GithubContinuationField|null} */
function githubContinuationFieldFrom(input) {
  /** @type {Record<string, unknown>} */
  const field = Object(input);
  if (!githubHasExactKeys(input, ['id', 'name', 'options']) || !githubIsId(field.id)
    || field.name !== 'Status' || !Array.isArray(field.options)) return null;
  const ids = new Set(), names = new Set();
  const options = [];
  for (const raw of /** @type {unknown[]} */ (field.options)) {
    /** @type {Record<string, unknown>} */
    const option = Object(raw);
    if (!githubHasExactKeys(raw, ['id', 'name']) || !githubIsId(option.id) || !githubIsId(option.name)
      || ids.has(option.id) || names.has(option.name)) return null;
    ids.add(option.id);
    names.add(option.name);
    options.push({ id: option.id, name: option.name });
  }
  return { id: field.id, name: 'Status', options };
}

/** @param {unknown} input @param {string} boundaryAt @param {Set<string>} eventIds
 * @returns {GithubContinuationProject|null} */
function githubContinuationProjectFrom(input, boundaryAt, eventIds) {
  /** @type {Record<string, unknown>} */
  const project = Object(input);
  /** @type {Record<string, unknown>} */
  const inventory = Object(project.inventory);
  const field = githubContinuationFieldFrom(project.statusField);
  if (!githubHasExactKeys(input, ['projectId', 'ownerKind', 'owner', 'number', 'title', 'statusField', 'inventory', 'items'])
    || !githubIsId(project.projectId) || (project.ownerKind !== 'user' && project.ownerKind !== 'organization')
    || !githubIsId(project.owner) || !githubIsCount(project.number) || project.number <= 0 || typeof project.title !== 'string' || !field
    || !Array.isArray(project.items) || !githubHasExactKeys(project.inventory, ['totalCount', 'readCount', 'excludedCount', 'complete'])
    || inventory.complete !== true || !githubIsCount(inventory.totalCount) || !githubIsCount(inventory.readCount)
    || !githubIsCount(inventory.excludedCount) || inventory.totalCount !== inventory.readCount
    || inventory.readCount !== project.items.length + inventory.excludedCount) return null;
  const itemIds = new Set(), issueIds = new Set();
  /** @type {GithubContinuationItem[]} */
  const items = [];
  for (const raw of /** @type {unknown[]} */ (project.items)) {
    /** @type {Record<string, unknown>} */
    const item = Object(raw);
    /** @type {Record<string, unknown>} */
    const issue = Object(item.issue);
    /** @type {Record<string, unknown>} */
    const coverage = Object(item.coverage);
    if (!githubHasExactKeys(raw, ['id', 'createdAt', 'isArchived', 'status', 'issue', 'coverage'])
      || !githubIsId(item.id) || itemIds.has(item.id) || !githubContinuationInstant(item.createdAt)
      || item.createdAt > boundaryAt || typeof item.isArchived !== 'boolean'
      || !(item.status === null || (typeof item.status === 'string' && field.options.some(o => o.name === item.status)))
      || !githubHasExactKeys(item.issue, ['id', 'number', 'repositoryId', 'createdAt', 'state', 'stateReason', 'closedAt', 'statusEvents', 'membershipEvents'])
      || !githubIsId(issue.id) || issueIds.has(issue.id) || !githubIsCount(issue.number) || !githubIsId(issue.repositoryId)
      || !githubContinuationInstant(issue.createdAt)
      || typeof issue.state !== 'string' || !GITHUB_ISSUE_STATES.includes(issue.state)
      || !(issue.stateReason === null || (typeof issue.stateReason === 'string' && GITHUB_STATE_REASONS.includes(issue.stateReason)))
      || (issue.state === 'OPEN' ? issue.closedAt !== null : !githubContinuationInstant(issue.closedAt) || issue.closedAt < issue.createdAt)
      || !Array.isArray(issue.statusEvents) || !Array.isArray(issue.membershipEvents)
      || !githubHasExactKeys(item.coverage, ['totalCount', 'readCount', 'retainedCount', 'complete'])
      || coverage.complete !== true || !githubIsCount(coverage.totalCount) || !githubIsCount(coverage.readCount)
      || !githubIsCount(coverage.retainedCount) || coverage.totalCount !== coverage.readCount
      || coverage.retainedCount > coverage.readCount
      || coverage.retainedCount !== issue.statusEvents.length + issue.membershipEvents.length) return null;
    itemIds.add(item.id);
    issueIds.add(issue.id);
    /** @type {GithubContinuationStatusEvent[]} */
    const statusEvents = [];
    for (const rawEvent of /** @type {unknown[]} */ (issue.statusEvents)) {
      /** @type {Record<string, unknown>} */
      const event = Object(rawEvent);
      if (!githubHasExactKeys(rawEvent, ['id', 'projectId', 'createdAt', 'previousStatus', 'status', 'wasAutomated'])
        || !githubIsId(event.id) || eventIds.has(event.id) || event.projectId !== project.projectId
        || !githubContinuationInstant(event.createdAt) || event.createdAt < issue.createdAt || event.createdAt > boundaryAt
        || typeof event.previousStatus !== 'string' || typeof event.status !== 'string' || typeof event.wasAutomated !== 'boolean') return null;
      eventIds.add(event.id);
      statusEvents.push({ id: event.id, projectId: project.projectId, createdAt: event.createdAt,
        previousStatus: event.previousStatus, status: event.status, wasAutomated: event.wasAutomated });
    }
    /** @type {GithubContinuationMembershipEvent[]} */
    const membershipEvents = [];
    // A card added as a draft joins, and records its add, before its issue exists; nothing else may predate the issue.
    for (const rawEvent of /** @type {unknown[]} */ (issue.membershipEvents)) {
      /** @type {Record<string, unknown>} */
      const event = Object(rawEvent);
      if (!githubHasExactKeys(rawEvent, ['id', 'projectId', 'kind', 'createdAt']) || !githubIsId(event.id)
        || eventIds.has(event.id) || event.projectId !== project.projectId || (event.kind !== 'added' && event.kind !== 'removed')
        || !githubContinuationInstant(event.createdAt) || (event.kind === 'removed' && event.createdAt < issue.createdAt) || event.createdAt > boundaryAt) return null;
      eventIds.add(event.id);
      membershipEvents.push({ id: event.id, projectId: project.projectId, kind: event.kind, createdAt: event.createdAt });
    }
    items.push({ id: item.id, createdAt: item.createdAt, isArchived: item.isArchived, status: item.status,
      issue: { id: issue.id, number: issue.number, repositoryId: issue.repositoryId, createdAt: issue.createdAt,
        state: issue.state, stateReason: issue.stateReason, closedAt: /** @type {string|null} */ (issue.closedAt), statusEvents, membershipEvents },
      coverage: { totalCount: coverage.totalCount, readCount: coverage.readCount, retainedCount: coverage.retainedCount, complete: true } });
  }
  return { projectId: project.projectId, ownerKind: project.ownerKind, owner: project.owner, number: project.number,
    title: project.title, statusField: field, inventory: { totalCount: inventory.totalCount, readCount: inventory.readCount,
      excludedCount: inventory.excludedCount, complete: true }, items };
}

/** @param {unknown} input @returns {{valid: true, value: GithubContinuation}|{valid: false, reason: string}} */
function githubContinuationFrom(input) {
  /** @type {Record<string, unknown>} */
  const value = Object(input);
  /** @param {string} cause */
  const invalid = cause => ({ valid: /** @type {const} */ (false), reason: cause + ' Attach a complete reconciled original history record.' });
  if (!githubHasExactKeys(input, ['format', 'version', 'boundaryAt', 'capturedAt', 'source', 'target'])
    || value.format !== 'flowgauge-github-continuation' || value.version !== 1
    || !githubContinuationInstant(value.boundaryAt) || !githubContinuationInstant(value.capturedAt) || value.boundaryAt > value.capturedAt) {
    return invalid('The continuation record has an unsupported format or boundary.');
  }
  const eventIds = new Set();
  const source = githubContinuationProjectFrom(value.source, value.boundaryAt, eventIds);
  const target = githubContinuationProjectFrom(value.target, value.boundaryAt, eventIds);
  if (!source || !target || target.ownerKind !== 'organization' || source.projectId === target.projectId) {
    return invalid('The continuation Project identities, inventory or native history are incomplete or contradictory.');
  }
  if (source.statusField.options.length !== target.statusField.options.length
    || source.statusField.options.some((option, i) => option.name !== target.statusField.options[i].name)) {
    return invalid('The original and replacement Status options do not match.');
  }
  const originals = new Map(source.items.map(item => [item.issue.id, item]));
  if (source.items.length !== target.items.length || target.items.some(item => {
    const original = originals.get(item.issue.id);
    return !original || original.issue.repositoryId !== item.issue.repositoryId || original.issue.number !== item.issue.number
      || original.issue.createdAt !== item.issue.createdAt || original.status !== item.status || original.isArchived !== item.isArchived;
  })) return invalid('The original and replacement baseline issues, Status or archive flags disagree.');
  return { valid: true, value: { format: 'flowgauge-github-continuation', version: 1,
    boundaryAt: value.boundaryAt, capturedAt: value.capturedAt, source, target } };
}

// Only this native subset is retained, never titles, labels, actors or pull-request evidence.
/** @param {unknown} input @returns {GithubContinuationTarget|null} */
function githubContinuationTargetEvidence(input) {
  /** @type {Record<string, unknown>} */
  const read = Object(input);
  const statusField = githubContinuationFieldFrom(read.statusField);
  if (!input || typeof input !== 'object' || !githubIsId(read.projectId) || !githubIsId(read.owner)
    || !githubIsCount(read.number) || !statusField || !Array.isArray(read.items)) return null;
  /** @type {GithubContinuationTargetItem[]} */
  const items = [];
  for (const raw of /** @type {unknown[]} */ (read.items)) {
    /** @type {Record<string, unknown>} */
    const item = Object(raw);
    if (githubExclusionKind(item)) continue;
    /** @type {Record<string, unknown>} */
    const issue = Object(item.issue);
    if (!githubIsId(item.id) || !githubIsInstant(item.createdAt) || typeof item.isArchived !== 'boolean'
      || !(item.status === null || typeof item.status === 'string') || typeof item.renamedTail !== 'boolean'
      || typeof item.unrecordedStatus !== 'boolean' || !githubIsId(issue.id) || !githubIsId(issue.repositoryId)
      || !githubIsCount(issue.number) || !Array.isArray(issue.statusEvents) || !Array.isArray(issue.membershipEvents)) return null;
    // Replacing a malformed value with null would erase an ordinary missing-data warning.
    if (!(issue.createdAt === null || typeof issue.createdAt === 'string')
      || !(issue.state === null || typeof issue.state === 'string')
      || !(issue.stateReason === null || typeof issue.stateReason === 'string')
      || !(issue.closedAt === null || typeof issue.closedAt === 'string')) return null;
    const statusEvents = [];
    for (const rawEvent of /** @type {unknown[]} */ (issue.statusEvents)) {
      /** @type {Record<string, unknown>} */
      const event = Object(rawEvent);
      if (!githubIsInstant(event.createdAt) || typeof event.previousStatus !== 'string' || typeof event.status !== 'string'
        || typeof event.wasAutomated !== 'boolean') return null;
      statusEvents.push({ createdAt: event.createdAt, previousStatus: event.previousStatus, status: event.status, wasAutomated: event.wasAutomated });
    }
    /** @type {GithubMembershipEvent[]} */
    const membershipEvents = [];
    for (const rawEvent of /** @type {unknown[]} */ (issue.membershipEvents)) {
      /** @type {Record<string, unknown>} */
      const event = Object(rawEvent);
      if (!githubIsInstant(event.createdAt) || (event.kind !== 'added' && event.kind !== 'removed')) return null;
      membershipEvents.push({ createdAt: event.createdAt, kind: event.kind });
    }
    items.push({ id: item.id, createdAt: item.createdAt, isArchived: item.isArchived, status: item.status,
      renamedTail: item.renamedTail, unrecordedStatus: item.unrecordedStatus,
      issue: { id: issue.id, number: issue.number, repositoryId: issue.repositoryId, createdAt: issue.createdAt,
        state: issue.state, stateReason: issue.stateReason, closedAt: issue.closedAt, statusEvents, membershipEvents } });
  }
  return { projectId: read.projectId, owner: read.owner, number: read.number, statusField, items };
}

/** @param {string} joinedAt @param {string|null} status @param {{createdAt: string, status: string}[]} events
 * @param {GithubContinuationField} field */
function githubContinuationTail(joinedAt, status, events, field) {
  const tail = events.filter(event => Date.parse(event.createdAt) >= Date.parse(joinedAt))
    .reduce((last, event) => !last || Date.parse(event.createdAt) >= Date.parse(last.createdAt) ? event : last,
      /** @type {{createdAt: string, status: string}|null} */ (null));
  const renamedTail = !!tail && !!tail.status && !field.options.some(option => option.name === tail.status);
  return { renamedTail, unrecordedStatus: !!tail && !renamedTail && tail.status !== (status || '') };
}

/** @param {unknown} input @param {GithubContinuation} attachment
 * @returns {{valid: true, value: Record<string, unknown>, targetEvidence: GithubContinuationTarget}|{valid: false, reason: string}} */
function githubContinuationCompose(input, attachment) {
  /** @type {Record<string, unknown>} */
  const read = Object(input);
  const targetEvidence = githubContinuationTargetEvidence(input);
  /** @param {string} cause */
  const invalid = cause => ({ valid: /** @type {const} */ (false), reason: cause + ' Reread the Project or attach a fresh complete reconciled history record.' });
  const { source, target, boundaryAt } = attachment;
  if (!targetEvidence) return invalid('The replacement returned unreadable native issue evidence for continuation.');
  if (targetEvidence.projectId !== target.projectId || targetEvidence.owner !== target.owner
    || targetEvidence.number !== target.number || targetEvidence.statusField.id !== target.statusField.id
    || targetEvidence.statusField.options.length !== target.statusField.options.length
    || targetEvidence.statusField.options.some((option, i) => option.id !== target.statusField.options[i].id || option.name !== target.statusField.options[i].name)) {
    return invalid('The replacement Project data is unreadable or no longer matches the continuation record.');
  }
  const originals = new Map(source.items.map(item => [item.issue.id, item]));
  const baselines = new Map(target.items.map(item => [item.issue.id, item]));
  /** @type {Map<unknown, {createdAt: string, renamedTail: boolean, unrecordedStatus: boolean,
   * statusEvents: GithubContinuationTargetItem['issue']['statusEvents'], membershipEvents: GithubMembershipEvent[]}>} */
  const composedItems = new Map();
  for (const item of targetEvidence.items) {
    const original = originals.get(item.issue.id);
    if (!original) {
      if (Date.parse(item.createdAt) <= Date.parse(boundaryAt)) return invalid('An unknown replacement issue joined at or before the continuation boundary.');
      continue;
    }
    const baseline = /** @type {GithubContinuationItem} */ (baselines.get(item.issue.id));
    if (item.issue.repositoryId !== original.issue.repositoryId || item.issue.number !== original.issue.number
      || item.issue.createdAt !== original.issue.createdAt) return invalid('A replacement issue no longer matches its original immutable identity.');
    const prefixStatuses = item.issue.statusEvents.filter(event => Date.parse(event.createdAt) <= Date.parse(boundaryAt));
    const prefixMembership = item.issue.membershipEvents.filter(event => Date.parse(event.createdAt) <= Date.parse(boundaryAt));
    if (prefixStatuses.length !== baseline.issue.statusEvents.length || prefixMembership.length !== baseline.issue.membershipEvents.length
      || prefixStatuses.some((event, i) => {
        const captured = baseline.issue.statusEvents[i];
        return event.createdAt !== captured.createdAt || event.previousStatus !== captured.previousStatus
          || event.status !== captured.status || event.wasAutomated !== captured.wasAutomated;
      }) || prefixMembership.some((event, i) => event.createdAt !== baseline.issue.membershipEvents[i].createdAt || event.kind !== baseline.issue.membershipEvents[i].kind)) {
      return invalid('The replacement native history no longer matches its captured setup prefix.');
    }
    const createdAt = Date.parse(item.createdAt) > Date.parse(boundaryAt) ? item.createdAt : original.createdAt;
    const statusEvents = [...original.issue.statusEvents.map(({ createdAt, previousStatus, status, wasAutomated }) =>
      ({ createdAt, previousStatus, status, wasAutomated })),
    ...item.issue.statusEvents.filter(event => Date.parse(event.createdAt) > Date.parse(boundaryAt))];
    const membershipEvents = [...original.issue.membershipEvents.map(({ kind, createdAt }) => ({ kind, createdAt })),
      ...item.issue.membershipEvents.filter(event => Date.parse(event.createdAt) > Date.parse(boundaryAt))];
    const flags = githubContinuationTail(createdAt, item.status, statusEvents, target.statusField);
    const originalFlags = githubContinuationTail(original.createdAt, original.status, original.issue.statusEvents, source.statusField);
    const originalTimeline = githubStatusTransitions({ ...original, ...originalFlags });
    if (original.issue.statusEvents.length && originalTimeline.transitions.length && (item.unrecordedStatus || flags.unrecordedStatus)) {
      return invalid('The replacement has a Status change without recorded history; the proven original timeline cannot be discarded.');
    }
    composedItems.set(item.id, { createdAt, ...flags, statusEvents, membershipEvents });
  }
  const items = (/** @type {Record<string, unknown>[]} */ (read.items)).map(item => {
    const composed = composedItems.get(item.id);
    return composed ? { ...item, createdAt: composed.createdAt, renamedTail: composed.renamedTail, unrecordedStatus: composed.unrecordedStatus,
      issue: { ...Object(item.issue), statusEvents: composed.statusEvents, membershipEvents: composed.membershipEvents } } : item;
  });
  return { valid: true, value: { ...read, items }, targetEvidence };
}

// GithubProjectRead → { outcome, reason, rawRows, columns, githubProject }.
//   'ok'                  — rawRows/columns are ready for state.rawRows/state.columns.
//   'no-supported-issues' — every item was excluded (or there were none). The counts still ride
//                           githubProject, so the card can say what happened instead of
//                           showing an empty success.
//   'invalid'             — the envelope could not be read; `reason` says what was wrong and
//                           nothing is counted, because nothing can be trusted.
/** @param {unknown} input @param {unknown} [continuation] @returns {GithubProjectConversion} */
function githubProjectToSnapshot(input, continuation) {
  /** @type {Record<string, unknown>} */
  const result = Object(input);
  /** @param {string} reason */
  const invalid = reason => ({ outcome: 'invalid', reason, rawRows: [], columns: [], githubProject: null });
  const readAt = new Date().toISOString();
  if (continuation !== undefined) {
    const native = githubProjectToSnapshot(input);
    if (native.outcome === 'invalid') return native;
    const checked = githubContinuationFrom(continuation);
    if (!checked.valid) return invalid(checked.reason);
    const composed = githubContinuationCompose(input, checked.value);
    if (!composed.valid) return invalid(composed.reason);
    const converted = githubProjectToSnapshot(composed.value);
    if (converted.githubProject) {
      converted.githubProject.continuation = { attachment: checked.value, targetEvidence: composed.targetEvidence };
      converted.rawRows = converted.rawRows.map(row => ({ ...row,
        github: { ...Object(row.github), continuationSourceId: checked.value.source.projectId } }));
    }
    return converted;
  }
  if (!input || typeof input !== 'object') return invalid('GitHub returned no Project.');
  if (!githubIsId(result.projectId)) return invalid('That Project came back without an identifier.');
  if (!githubIsId(result.owner)) return invalid('That Project came back without an owner.');
  if (!githubIsCount(result.number)) return invalid('That Project came back without a whole Project number.');
  if (typeof result.title !== 'string') return invalid('That Project came back without a title.');
  if (!Array.isArray(result.items)) return invalid('That Project came back without a list of items.');
  if (!githubIsCount(result.foreignProjectEvents) || !githubIsCount(result.unreadableClosingPrs) || !githubIsCount(result.closingPrsCapped)) {
    return invalid('That Project came back without the totals of its Status history read.');
  }
  // A Project read through its merged pull requests carries its CI permissions beside the revert totals and
  // the budget reset, and may still owe CI verdicts; one read only as far as its card history carries none of
  // the four, and its records carry no evidence.
  const evidence = Object.hasOwn(result, 'ciPermissions');
  /** @type {{ciPermissions: NonNullable<ReturnType<typeof githubCiPermissionsFrom>>, ciBudgetReset: string|null}|{mergedNotRead: true}} */
  let evidenceFields = { mergedNotRead: true };
  if (evidence) {
    if (!['unreadableRevertRefs', 'revertRefsCapped'].every(k => githubIsCount(result[k]))) {
      return invalid('That Project came back without the totals of its revert read.');
    }
    const ciPermissions = githubCiPermissionsFrom(result.ciPermissions);
    if (!ciPermissions) return invalid('That Project came back without a readable list of the CI permissions it was read under.');
    if (result.ciBudgetReset !== null && !githubIsResetInstant(result.ciBudgetReset)) {
      return invalid('That Project came back without a readable time for GitHub’s request budget to return.');
    }
    evidenceFields = { ciPermissions, ciBudgetReset: result.ciBudgetReset };
  } else if (['ciBudgetReset', 'unreadableRevertRefs', 'revertRefsCapped'].some(k => Object.hasOwn(result, k))) {
    return invalid('That Project came back with part of its merged pull request read but not the CI permissions it was read under.');
  }

  let statusFieldId = null;
  const statusOptions = [];
  if (result.statusField != null) {
    /** @type {Record<string, unknown>} */
    const field = Object(result.statusField);
    if (typeof result.statusField !== 'object' || !githubIsId(field.id) || typeof field.name !== 'string' || !Array.isArray(field.options)) {
      return invalid('The Status field came back in a shape Flowgauge could not read.');
    }
    const optionIds = new Set();
    const optionNames = new Set();
    for (const rawOption of /** @type {unknown[]} */ (field.options)) {
      /** @type {Record<string, unknown>} */
      const option = Object(rawOption);
      if (!rawOption || typeof rawOption !== 'object' || !githubIsId(option.id) || !githubIsId(option.name)) {
        return invalid('A Status option came back without an identifier or a name.');
      }
      // A repeated id or name would make two Project stages indistinguishable in the workflow.
      if (optionIds.has(option.id) || optionNames.has(option.name)) return invalid('Two Status options share an identifier or a name.');
      optionIds.add(option.id);
      optionNames.add(option.name);
      statusOptions.push({ id: option.id, name: option.name });
    }
    statusFieldId = field.id;
  }

  const excluded = new Map(GITHUB_EXCLUSION_CLASSES.map(c => [c.kind, 0]));
  /** @type {Map<string, number>} */
  const missing = new Map();
  /** @param {string} field */
  const note = field => missing.set(field, (missing.get(field) || 0) + 1);
  const itemIds = new Set();
  const issueIds = new Set();
  const issueKeys = new Set();
  /** @type {RawIssueRow[]} */
  const rawRows = [];
  // Object.fromEntries cannot carry key names: every key comes from the constant.
  const history = /** @type {GithubProjectHistory} */ (Object.fromEntries((evidence ? GITHUB_HISTORY_COUNTS : GITHUB_LEGACY_HISTORY_COUNTS).map(k => [k, 0])));
  const reviewIdentities = { ids: new Map(), names: new Map() };
  // The repositories the items live in, counted as the desktop read counts them for the review and deployment
  // read: an item with issue content lives in its issue's repository, one with pull request content in its
  // pull request's, and a draft or redacted item in none.
  /** @type {{id: string, nameWithOwner: string, items: number}[]} */
  const repositories = [];
  /** @param {string} id @param {string} nameWithOwner @returns {boolean} false when GitHub named one repository two ways */
  const livesIn = (id, nameWithOwner) => {
    const known = repositories.find(repository => repository.id === id || repository.nameWithOwner === nameWithOwner);
    if (!known) repositories.push({ id, nameWithOwner, items: 1 });
    else if (known.id !== id || known.nameWithOwner !== nameWithOwner) return false;
    else known.items++;
    return true;
  };
  const NAMED_TWO_WAYS = 'That Project came back naming one repository two ways.';

  for (const rawItem of /** @type {unknown[]} */ (result.items)) {
    /** @type {Record<string, unknown>} */
    const item = Object(rawItem);
    if (!rawItem || typeof rawItem !== 'object') return invalid('A Project item came back as something other than an item.');
    if (!githubIsId(item.id)) return invalid('A Project item came back without an identifier.');
    if (itemIds.has(item.id)) return invalid(`Two Project items share the identifier ${item.id}.`);
    itemIds.add(item.id);
    if (typeof item.itemType !== 'string') return invalid(`Project item ${item.id} came back without a type.`);
    if (typeof item.isArchived !== 'boolean') return invalid(`Project item ${item.id} did not say whether it is archived.`);
    if (item.contentType != null && typeof item.contentType !== 'string') return invalid(`Project item ${item.id} came back with an unreadable content type.`);
    if (item.status != null && typeof item.status !== 'string') return invalid(`Project item ${item.id} came back with an unreadable Status.`);

    const kind = githubExclusionKind(item);
    if (kind) {
      excluded.set(kind, (/** @type {number} */ (excluded.get(kind))) + 1);
      // An excluded item is no work item, but its repository's reviews and deployments are still read.
      const content = item.contentType === 'PullRequest' ? item.pullRequest : item.contentType === 'Issue' ? item.issue : undefined;
      if (content !== undefined) {
        /** @type {Record<string, unknown>} */
        const home = Object(content);
        if (!content || typeof content !== 'object' || !githubIsId(home.repositoryId) || !githubIsId(home.repository)) {
          return invalid(`Project item ${item.id} came back without the repository it lives in.`);
        }
        if (!livesIn(home.repositoryId, home.repository)) return invalid(NAMED_TWO_WAYS);
      }
      continue;
    }

    // Issue content with no issue behind it is a broken envelope, NOT a redacted card: a
    // redacted card says so in its own type and carries no content type at all.
    /** @type {Record<string, unknown>} */
    const issue = Object(item.issue);
    if (!item.issue || typeof item.issue !== 'object') return invalid(`Project item ${item.id} says it holds an issue but carried none.`);
    if (!githubIsId(issue.id)) return invalid('An issue in this Project came back without an identifier.');
    if (issueIds.has(issue.id)) return invalid(`Two Project items carry the same issue ${issue.id}.`);
    issueIds.add(issue.id);
    if (!githubIsCount(issue.number)) return invalid(`Issue ${issue.id} came back without a whole issue number.`);
    if (typeof issue.title !== 'string') return invalid(`Issue ${issue.id} came back without a title.`);
    if (!githubIsId(issue.repository) || !githubIsId(issue.repositoryId)) return invalid(`Issue ${issue.id} came back without its repository.`);
    if (!livesIn(issue.repositoryId, issue.repository)) return invalid(NAMED_TWO_WAYS);
    if (issue.parentKey != null && !githubIsId(issue.parentKey)) return invalid(`Issue ${issue.id} came back with an unreadable parent key.`);
    if (issue.issueType != null && typeof issue.issueType !== 'string') return invalid(`Issue ${issue.id} came back with an unreadable issue type.`);
    if (!githubIsCount(issue.subIssueCount)) return invalid(`Issue ${issue.id} came back without a readable sub-issue count.`);
    /** @type {unknown} */
    const labels = issue.labels;
    if (!Array.isArray(labels) || !(/** @type {unknown[]} */ (labels)).every(l => typeof l === 'string')) return invalid(`Issue ${issue.id} came back with unreadable labels.`);
    if (!githubLabelEventsValid(issue.labelEvents)) return invalid(`Issue ${issue.id} came back with unreadable label history.`);
    // The Status history is untrusted too: a timeline built from a value GitHub could not have
    // returned would re-date the card's whole flow.
    if (!githubIsInstant(item.createdAt)) return invalid(`Project item ${item.id} came back without the date it joined the Project.`);
    if (typeof item.renamedTail !== 'boolean') return invalid(`Project item ${item.id} did not say whether its last Status move names a retired Status.`);
    if (typeof item.unrecordedStatus !== 'boolean') return invalid(`Project item ${item.id} did not say whether GitHub has a record of its current Status.`);
    /** @type {unknown} */
    const statusEvents = issue.statusEvents;
    /** @param {unknown} value @returns {value is {createdAt: string, previousStatus: string, status: string, wasAutomated: boolean}} */
    const validStatusEvent = value => {
      /** @type {Record<string, unknown>} */
      const e = Object(value);
      return !!value && typeof value === 'object' && githubIsInstant(e.createdAt)
        && typeof e.previousStatus === 'string' && typeof e.status === 'string' && typeof e.wasAutomated === 'boolean';
    };
    if (!Array.isArray(statusEvents) || !statusEvents.every(validStatusEvent)) {
      return invalid(`Issue ${issue.id} came back with an unreadable Status history.`);
    }
    /** @type {unknown} */
    const membershipEvents = issue.membershipEvents;
    /** @param {unknown} value @returns {value is GithubMembershipEvent} */
    const validMembershipEvent = value => {
      /** @type {Record<string, unknown>} */
      const e = Object(value);
      return !!value && typeof value === 'object' && (e.kind === 'added' || e.kind === 'removed') && githubIsInstant(e.createdAt);
    };
    if (!Array.isArray(membershipEvents) || !membershipEvents.every(validMembershipEvent)) {
      return invalid(`Issue ${issue.id} came back with an unreadable record of joining and leaving the Project.`);
    }
    const prs = issue.closingPrs;
    if (!githubClosingPrsValid(prs, reviewIdentities, evidence, evidence)) {
      return invalid(`Issue ${issue.id} came back with unreadable closing pull requests.`);
    }

    // The key is repository-qualified because an issue number only counts within a repository
    // and one Project spans many. Two rows under one key would be double-counted everywhere.
    const key = `${issue.repository}#${issue.number}`;
    if (issueKeys.has(key)) return invalid(`Two issues in this Project are both ${key}.`);
    issueKeys.add(key);

    // Open/closed and the close reason are carried, never inferred: an unreadable one becomes
    // nothing at all and is disclosed, because the alternative is a value that reads as
    // delivered. A close reason is expected on a closed issue; on an open one its absence is
    // just what "not closed yet" looks like.
    const issueState = typeof issue.state === 'string' && GITHUB_ISSUE_STATES.includes(issue.state) ? issue.state : null;
    if (issueState === null) note('State');
    const stateReason = typeof issue.stateReason === 'string' && GITHUB_STATE_REASONS.includes(issue.stateReason) ? issue.stateReason : null;
    if (stateReason === null && (issueState === 'CLOSED' || issue.stateReason != null)) note('Resolution');

    let created = '';
    if (githubIsInstant(issue.createdAt)) created = issue.createdAt; else note('Created');
    let updated = '';
    if (githubIsInstant(issue.updatedAt)) updated = issue.updatedAt; else note('Updated');
    let closed = '';
    if (githubIsInstant(issue.closedAt)) closed = issue.closedAt;
    else if (issueState === 'CLOSED' || issue.closedAt != null) note('Resolved');

    // The native issue type only: an untyped item takes its type from its labels at normalise time.
    const type = githubIsId(issue.issueType) ? issue.issueType.trim() : '';

    // Trimmed like the live Jira path, so a padded option name canonicalises to the same
    // detected status as the Status option the workflow is seeded from. Disclosed on the
    // trimmed cell, not on item.status: a whitespace-only option name emits blank and is
    // just as absent as no value at all.
    const status = item.status == null ? '' : item.status.trim();
    if (!status) note('Status');

    /** @type {Record<string, unknown> & {'Issue key': string, Summary: string, 'Issue Type': string, Status: string, Resolution: string, github?: Record<string, unknown>}} */
    const row = {
      'Issue key': key,
      'Summary': issue.title,
      'Issue Type': type,
      'Status': status,
      // Every closed issue stops its clock, so a closed one with no readable reason still names
      // itself closed; whether it was DELIVERED is isCompleted's call alone, from row.github.
      'Resolution': issueState === 'CLOSED' ? (stateReason || 'CLOSED') : '',
      'Created': created,
      'Resolved': closed,
      'Updated': updated,
      'Parent key': issue.parentKey ?? '',
    };
    // One label per column (Labels, Labels_1, …) — the repeated-header convention
    // collectMultiValue() already harvests. A single joined cell would collapse to one
    // pseudo-label and break the Label breakdown.
    labels.forEach((label, i) => { row[i === 0 ? 'Labels' : `Labels_${i}`] = label; });
    // Source metadata rides the raw row so mapNormalizedIssueFields carries it onto the normalized
    // row through the ONE existing seam: the identities that have no CSV column, the two GitHub
    // facts the delivery classification reads without re-deriving them from a cell, the
    // closing pull requests, retired-name tail and unrecorded-Status flag the history cross-checks
    // read, and the sub-issue count that makes an issue a parent item.
    row.github = /** @satisfies {GithubQualityMetadata & Record<string, unknown>} */ ({
      issueId: issue.id,
      itemId: item.id,
      repositoryId: issue.repositoryId,
      state: issueState,
      stateReason,
      isArchived: item.isArchived,
      closingPrMergedAt: prs === null ? null : prs.mergedAt,
      // Copied, so the evidence the later stages write onto these records never reaches the answer they came from.
      closingPrReviews: prs === null ? null : prs.reviews.map(/** @param {GithubReviewRecord} record */ record => ({ ...record })),
      closingPrsUnreadable: prs === null,
      closingPrsCapped: prs !== null && prs.capped,
      renamedTail: item.renamedTail,
      unrecordedStatus: item.unrecordedStatus,
      subIssueCount: issue.subIssueCount,
      labelEvents: issue.labelEvents.slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
      blockedReadAt: readAt,
    });

    const timeline = githubStatusTransitions({ createdAt: item.createdAt, status: typeof item.status === 'string' ? item.status : null,
      unrecordedStatus: item.unrecordedStatus, issue: { state: issue.state, closedAt: issue.closedAt,
        statusEvents, membershipEvents } });
    // A cleared Status would otherwise make this indistinguishable from a never-placed card.
    if (timeline.kind === 'addedClosed' && !status) row.github.addedClosed = true;
    history[/** @type {(typeof GITHUB_LEGACY_HISTORY_COUNTS)[number]} */ (timeline.kind)]++;
    if (timeline.rejoined) history.rejoined++;
    if (timeline.rejoinedWithoutRemoval) history.rejoinedWithoutRemoval++;
    if (timeline.statusCleared) history.statusCleared++;
    if (item.renamedTail) history.renamedTail++;
    if (row.github.closingPrsUnreadable) history.unreadableClosingPrs++;
    if (row.github.closingPrsCapped) history.closingPrsCapped++;
    history.automatedMoves += statusEvents.filter(e => e.wasAutomated).length;
    // One row per move, the card's own cells repeated; a card with no timeline is one row with
    // blank transition cells, as a zero-history Jira issue is.
    const moves = timeline.transitions.length ? timeline.transitions : [{ from: '', to: '', at: '' }];
    moves.forEach(t => rawRows.push({
      ...row,
      'Status Transition.from': t.from,
      'Status Transition.to': t.to,
      'Status Transition.date': t.at,
      'Status Transition.authorDisplayName': '',
    }));
  }
  history.foreignProjectEvents = result.foreignProjectEvents;
  // Both counted from the rows held, like unreadableClosingPrs, so a stored Project can be
  // checked against its own records.
  if (evidence) {
    history.unreadableRevertRefs = githubUnreadableRevertRefs(rawRows);
    history.revertRefsCapped = githubCappedRevertRefs(rawRows);
  }

  return {
    outcome: rawRows.length ? 'ok' : 'no-supported-issues',
    reason: rawRows.length ? '' : 'No supported issues in this Project.',
    rawRows,
    columns: GITHUB_READ_COLUMNS.slice(),
    githubProject: {
      id: result.projectId,
      explicitLabelPrecedence: true,
      owner: result.owner,
      number: result.number,
      title: result.title,
      statusFieldId,
      statusOptions,
      exclusions: GITHUB_EXCLUSION_CLASSES.map(c => ({ kind: c.kind, count: /** @type {number} */ (excluded.get(c.kind)), reason: c.reason })),
      missingFields: [...GITHUB_MISSING_FIELDS].filter(([field]) => missing.has(field))
        .map(([field, reason]) => ({ field, count: /** @type {number} */ (missing.get(field)), reason })),
      history,
      // The repository holding the most items first, equals by name.
      repositories: repositories.sort((a, b) => b.items - a.items || (a.nameWithOwner < b.nameWithOwner ? -1 : 1))
        .map(({ id, nameWithOwner }) => /** @type {GithubProjectRepository} */ ({ id, nameWithOwner })),
      ...evidenceFields,
    },
  };
}
const GITHUB_REPOSITORY_COLUMNS = ['Issue key', 'Summary', 'Issue Type', 'Status', 'Resolution', 'Created', 'Resolved', 'Updated', 'Labels'];
const GITHUB_REPOSITORY_EMPTY = 'No issues are filed in this repository. Choose another repository. Your current dataset is unchanged.';
const GITHUB_REPOSITORIES_READ_LIMITS = 'Choose up to 100 repositories. Combined reads stop after 100 GitHub requests and keep 50 requests or points in reserve. All selected issue inventories are read before additional pull request checks. Remaining requests are used for those checks; any limits are named for each affected repository. An incomplete issue inventory never replaces your current dataset.';
/** @param {unknown} value @returns {value is string} */
const githubRepositoryNameValid = value => typeof value === 'string'
  && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(value)
  && !['.', '..'].includes(value.split('/')[1]);
/** @param {unknown} value @returns {value is string} */
const githubRepositoryNodeIdValid = value => typeof value === 'string' && /^[A-Za-z0-9_+/=-]{1,256}$/.test(value);

/** @param {unknown} input @returns {input is {id: string, installationId: number, nameWithOwner: string, isPrivate: boolean, isArchived: boolean, hasIssues: boolean}} */
const githubRepositoryChoiceValid = input => {
  /** @type {Record<string, unknown>} */
  const repository = Object(input);
  return !!input && typeof input === 'object'
    && githubRepositoryNodeIdValid(repository.id)
    && githubIsCount(repository.installationId) && repository.installationId > 0
    && githubRepositoryNameValid(repository.nameWithOwner)
    && ['isPrivate', 'isArchived', 'hasIssues'].every(k => typeof repository[k] === 'boolean');
};

// `allowNotRead` admits the marker of a repository read whose merged pull requests are still to come; the
// merged answer's own summaries never carry it.
/** @param {unknown} input @param {boolean} allowOptionalFailure @param {boolean} [allowNotRead] @returns {input is {kind: 'read', readCount: number, totalCount: number, unlinkedCount: number, capped: boolean}|{kind: 'unavailable', reason: 'access'|'read-failed'|'budget'}|{kind: 'notread'}} */
function githubRepositoryMergedSummaryValid(input, allowOptionalFailure = false, allowNotRead = false) {
  /** @type {Record<string, unknown>} */
  const merged = Object(input);
  if (merged.kind === 'notread') return allowNotRead && githubHasExactKeys(input, ['kind']);
  return merged.kind === 'read'
    ? githubHasExactKeys(input, ['kind', 'readCount', 'totalCount', 'unlinkedCount', 'capped'])
      && githubIsCount(merged.readCount) && githubIsCount(merged.totalCount) && githubIsCount(merged.unlinkedCount)
      && merged.unlinkedCount <= merged.readCount && merged.readCount <= merged.totalCount
      && merged.readCount <= 1000 && typeof merged.capped === 'boolean'
      && (merged.capped ? merged.readCount < merged.totalCount : merged.readCount === merged.totalCount)
    : githubHasExactKeys(input, ['kind', 'reason']) && merged.kind === 'unavailable' && (merged.reason === 'access' || (allowOptionalFailure && ['read-failed', 'budget'].includes(/** @type {string} */ (merged.reason))));
}

// A staged read pairs the two shapes: records with the legacy keys alone sit under an unread summary, and records
// with revert and CI evidence under any other. Neither shape is admitted under the other's summary.
/** @param {{kind: string}} merged @param {readonly unknown[]} reviews */
const githubRepositoryEvidenceStageValid = (merged, reviews) =>
  reviews.every(record => githubHasExactKeys(record, merged.kind === 'notread' ? githubReviewKeys : githubEvidenceReviewKeys));
// Members of one combined read are all at the first stage or all past it.
/** @param {{mergedPullRequests: {kind: string}}} a @param {{mergedPullRequests: {kind: string}}} b */
const githubSameMergedStage = (a, b) => (a.mergedPullRequests.kind === 'notread') === (b.mergedPullRequests.kind === 'notread');

// The native repository DTO supplies filed issues, never Project placement or stage history.
/** @param {unknown} input @param {boolean} allowRepositoryBudgetStop */
function githubRepositoryToSnapshot(input, allowRepositoryBudgetStop = false) {
  /** @type {Record<string, unknown>} */
  const payload = Object(input);
  /** @param {string} reason */
  const invalid = reason => ({ outcome: 'invalid', reason, rawRows: [], columns: [], githubRepository: null });
  if (!input || typeof input !== 'object') return invalid('GitHub returned no repository read.');
  const repository = payload.repository;
  if (!githubRepositoryChoiceValid(repository)) {
    return invalid('GitHub returned an unreadable repository identity. Choose the repository again.');
  }
  if (!repository.hasIssues) return invalid('Issues are disabled in this repository. Choose another repository. Your current dataset is unchanged.');
  if (!githubBlockedInstantValid(payload.readAt) || !Array.isArray(payload.issues)) {
    return invalid('GitHub returned an incomplete repository read. Load the repository again.');
  }
  const ciPermissions = githubCiPermissionsFrom(payload.ciPermissions, allowRepositoryBudgetStop);
  if (!ciPermissions || (payload.ciBudgetReset !== null && !githubIsResetInstant(payload.ciBudgetReset))) {
    return invalid('GitHub returned unreadable CI permissions or budget reset. Reload the repository. Your current dataset is unchanged.');
  }
  const merged = payload.mergedPullRequests;
  if (!githubRepositoryMergedSummaryValid(merged, allowRepositoryBudgetStop, true)) return invalid('GitHub returned an unreadable merged pull request summary. Reload the repository. Your current dataset is unchanged.');
  const reviewIdentities = { ids: new Map(), names: new Map() };
  const ids = new Set();
  const numbers = new Set();
  const columns = GITHUB_REPOSITORY_COLUMNS.slice();
  /** @type {RawIssueRow[]} */
  const rawRows = [];
  for (const rawIssue of /** @type {unknown[]} */ (payload.issues)) {
    /** @type {Record<string, unknown>} */
    const issue = Object(rawIssue);
    /** @type {unknown} */
    const labels = issue.labels;
    if (!rawIssue || typeof rawIssue !== 'object' || !githubRepositoryNodeIdValid(issue.id) || ids.has(issue.id)
      || !githubIsCount(issue.number) || issue.number <= 0 || numbers.has(issue.number)
      || typeof issue.title !== 'string' || !GITHUB_ISSUE_STATES.includes(issue.state)
      || !(issue.stateReason === null || GITHUB_STATE_REASONS.includes(issue.stateReason))
      || !githubBlockedInstantValid(issue.createdAt) || !githubBlockedInstantValid(issue.updatedAt)
      || (issue.state === 'OPEN' ? issue.closedAt !== null
        : !githubBlockedInstantValid(issue.closedAt) || Date.parse(issue.closedAt) < Date.parse(issue.createdAt))
      || issue.repositoryId !== repository.id || issue.repository !== repository.nameWithOwner
      || !(issue.issueType === null || typeof issue.issueType === 'string')
      || !githubIsCount(issue.subIssueCount) || !Array.isArray(labels)
      || !(/** @type {unknown[]} */ (labels)).every(label => typeof label === 'string') || new Set(labels).size !== labels.length) {
      return invalid('GitHub returned an unreadable repository issue. Load the repository again. Your current dataset is unchanged.');
    }
    const prs = issue.closingPrs;
    if (!githubClosingPrsValid(prs, reviewIdentities, true)
      || (prs !== null && !githubRepositoryEvidenceStageValid(merged, prs.reviews))) {
      return invalid('GitHub returned unreadable closing pull requests. Reload the repository. Your current dataset is unchanged.');
    }
    ids.add(issue.id);
    numbers.add(issue.number);
    /** @type {Record<string, unknown> & {'Issue key': string, Summary: string, 'Issue Type': string, Status: string, Resolution: string, github?: Record<string, unknown>}} */
    const row = {
      'Issue key': `${repository.nameWithOwner}#${issue.number}`,
      'Summary': issue.title,
      'Issue Type': issue.issueType || '',
      'Status': '',
      'Resolution': issue.state === 'CLOSED' ? (typeof issue.stateReason === 'string' && issue.stateReason || 'CLOSED') : '',
      'Created': issue.createdAt,
      'Resolved': issue.closedAt || '',
      'Updated': issue.updatedAt,
      'Labels': labels[0] || '',
      github: /** @satisfies {GithubQualityMetadata & Record<string, unknown>} */ ({
        sourceKind: 'repository', issueId: issue.id, repositoryId: issue.repositoryId,
        state: issue.state, stateReason: issue.stateReason, subIssueCount: issue.subIssueCount,
        closingPrMergedAt: prs === null ? null : prs.mergedAt, closingPrReviews: prs === null ? null : prs.reviews,
        closingPrsUnreadable: prs === null, closingPrsCapped: prs !== null && prs.capped,
      }),
    };
    labels.slice(1).forEach((label, i) => {
      const column = `Labels_${i + 1}`;
      if (!columns.includes(column)) columns.push(column);
      row[column] = label;
    });
    rawRows.push(row);
  }
  return {
    outcome: rawRows.length ? 'ok' : 'no-supported-issues',
    reason: rawRows.length ? '' : GITHUB_REPOSITORY_EMPTY,
    rawRows, columns,
    githubRepository: { id: repository.id, installationId: repository.installationId,
      nameWithOwner: repository.nameWithOwner, readAt: payload.readAt, issueCount: rawRows.length,
      ciPermissions, ciBudgetReset: payload.ciBudgetReset, mergedPullRequests: merged },
  };
}

const GITHUB_ENGINEERING_STATES = ['OPEN', 'CLOSED', 'MERGED'];
const GITHUB_ENGINEERING_EVIDENCE = ['read', 'draft-history-capped', 'draft-history-unreadable', 'reviews-capped', 'author-unknown'];
const GITHUB_ENGINEERING_UNAVAILABLE = ['access', 'read-failed', 'request-cap', 'budget'];
const GITHUB_ENGINEERING_PULL_LIMIT = 200;
// The review read's `reviews(first:30)`: a pull request cannot be sent back more often than it has reviews read.
const GITHUB_ENGINEERING_REVIEW_LIMIT = 30;
const GITHUB_REVIEW_ROUNDS_UNKNOWN = ['reviews-capped', 'author-unknown'];
/** @param {unknown} v @returns {v is string} */
const githubEngineeringInstant = v => githubIsResetInstant(v) && githubBlockedInstantValid(v);
// The same rule the review read applies to its own pull requests (`read_pull_lifecycle` in the desktop app), so a
// stored state and its dates cannot disagree. Runs after the dates and the state are known to be valid.
/** @param {Record<string, unknown>} pull */
const githubPullStateAgreesWithDates = pull => {
  const { state, createdAt, closedAt, mergedAt } = /** @type {{state: string, createdAt: string, closedAt: string|null, mergedAt: string|null}} */ (pull);
  if (state === 'OPEN') return closedAt === null && mergedAt === null;
  if (state === 'CLOSED') return closedAt !== null && mergedAt === null && closedAt >= createdAt;
  return mergedAt !== null && closedAt !== null && mergedAt >= createdAt && closedAt >= mergedAt;
};
// No instant of a pull request lies before it opened or after the read that wrote it. A first response may precede
// `readyAt`: the pull request was responded to while a draft. Runs after the dates are known to be valid.
/** @param {Record<string, unknown>} pull @param {string} readAt */
const githubPullDatesInOrder = (pull, readAt) => {
  const created = Date.parse(/** @type {string} */ (pull.createdAt));
  const read = Date.parse(readAt);
  return created <= read && ['readyAt', 'firstResponseAt', 'mergedAt', 'closedAt'].every(key => {
    const instant = pull[key] === null ? null : Date.parse(/** @type {string} */ (pull[key]));
    return instant === null || (instant >= created && instant <= read);
  });
};

const GITHUB_CHANGE_UNAVAILABLE = ['permission', ...GITHUB_ENGINEERING_UNAVAILABLE];
// The desktop read names a dropped connection `unreachable`; the page keeps no reason for it and records it as `read-failed`.
/** @param {string} reason */
const githubEngineeringReasonRecorded = reason => reason === 'unreachable' ? 'read-failed' : reason;
const GITHUB_CHANGE_TRACES = ['traced', 'awaiting', 'untraced', 'outside-history', 'statuses-capped'];
const GITHUB_CHANGE_COMMITS = ['read', 'capped', 'unreadable', 'not-read'];
const GITHUB_CHANGE_LIST_LIMIT = 300;
const GITHUB_CHANGE_COMMIT_TIMES_LIMIT = 249;
const GITHUB_CHANGE_COMMIT_READS_LIMIT = 100;

// The change evidence of one member, as the deployment read answers it or a Snapshot stored it, copied
// field by field so nothing else survives. Every bound is one `read_changes` in the desktop app keeps:
// the lists hold at most 300, a commit list of 250 is capped and keeps no times, and 100 traced merges
// have theirs read. A live read carries `productionDeployments`; a Snapshot saved before they were kept does not, and
// stays without. `reason` completes "pull request and deployment evidence …" as the review one does.
/** @param {unknown} value @param {boolean} live
 * @returns {{changes: GithubEngineeringChanges, reason: ''}|{changes: null, reason: string}} */
function githubEngineeringChangesFrom(value, live) {
  /** @param {string} reason */
  const refuse = reason => ({ changes: null, reason });
  const fields = 'has fields other than the ones a deployment read writes';
  const wrong = 'holds a state or evidence value a deployment read never writes';
  const notInstant = 'holds a date that is not a valid instant';
  /** @type {Record<string, unknown>} */
  const changes = Object(value);
  if (changes.status === 'unavailable') {
    if (!githubHasExactKeys(changes, ['status', 'reason', 'reset', 'deploymentsMissing'])) return refuse(fields);
    if (!(changes.reset === null || githubEngineeringInstant(changes.reset))) return refuse(notInstant);
    const missing = changes.deploymentsMissing;
    if (!Array.isArray(missing) || !missing.every(login => typeof login === 'string' && GITHUB_LOGIN_RE.test(login))) {
      return refuse('names an account that is not a GitHub login');
    }
    const reason = githubEngineeringReasonRecorded(/** @type {string} */ (changes.reason));
    if (!GITHUB_CHANGE_UNAVAILABLE.includes(reason) || (reason !== 'budget' && changes.reset !== null)
      || missing.length !== (reason === 'permission' ? 1 : 0)) return refuse(wrong);
    return { changes: { status: 'unavailable', reason: /** @type {'permission'|'access'|'read-failed'|'request-cap'|'budget'} */ (reason),
      reset: /** @type {string|null} */ (changes.reset), deploymentsMissing: missing.slice() }, reason: '' };
  }
  if (changes.status !== 'read') return refuse(wrong);
  /** @type {Record<string, unknown>} */
  const deployments = Object(changes.deployments);
  /** @type {Record<string, unknown>} */
  const pulls = Object(changes.pulls);
  const hasProduction = live || Object.hasOwn(changes, 'productionDeployments');
  if (!githubHasExactKeys(changes, ['status', 'readAt', 'deployments', 'pulls', 'merges', ...(hasProduction ? ['productionDeployments'] : [])])
    || (hasProduction && !Array.isArray(changes.productionDeployments))
    || !githubHasExactKeys(deployments, ['read', 'capped', 'oldestCreatedAt', 'production', 'statusesCapped'])
    || !githubHasExactKeys(pulls, ['read', 'capped', 'oldestCreatedAt']) || !Array.isArray(changes.merges)) return refuse(fields);
  if (!githubEngineeringInstant(changes.readAt)
    || [deployments, pulls].some(list => !(list.oldestCreatedAt === null || githubEngineeringInstant(list.oldestCreatedAt)))) return refuse(notInstant);
  const readAt = changes.readAt;
  const oldestPull = /** @type {string|null} */ (pulls.oldestCreatedAt);
  const oldestDeployment = /** @type {string|null} */ (deployments.oldestCreatedAt);
  const [deploymentsRead, production, statusesCapped, pullsRead] = [deployments.read, deployments.production, deployments.statusesCapped, pulls.read];
  if (!githubIsCount(deploymentsRead) || !githubIsCount(production) || !githubIsCount(statusesCapped) || !githubIsCount(pullsRead)
    || typeof deployments.capped !== 'boolean' || typeof pulls.capped !== 'boolean'
    || statusesCapped > production || production > deploymentsRead || deploymentsRead > GITHUB_CHANGE_LIST_LIMIT || pullsRead > GITHUB_CHANGE_LIST_LIMIT
    || (oldestDeployment === null) !== (deploymentsRead === 0) || (oldestPull === null) !== (pullsRead === 0)) return refuse(wrong);
  /** @type {GithubProductionDeployment[]|undefined} */
  let copiedProduction;
  if (hasProduction) {
    const records = /** @type {unknown[]} */ (changes.productionDeployments);
    copiedProduction = [];
    for (const raw of records) {
      /** @type {Record<string, unknown>} */
      const record = Object(raw);
      if (!githubHasExactKeys(raw, ['succeededAt', 'statusesCapped'])) return refuse(fields);
      if (!(record.succeededAt === null || githubEngineeringInstant(record.succeededAt))) return refuse(notInstant);
      const succeededAt = /** @type {string|null} */ (record.succeededAt);
      if (typeof record.statusesCapped !== 'boolean' || (record.statusesCapped && succeededAt !== null)
        || (succeededAt !== null && (oldestDeployment === null || succeededAt < oldestDeployment || succeededAt > readAt))) return refuse(wrong);
      copiedProduction.push({ succeededAt, statusesCapped: record.statusesCapped });
    }
    if (records.length !== production || copiedProduction.filter(record => record.statusesCapped).length !== statusesCapped) return refuse(wrong);
  }
  const merges = changes.merges;
  if (merges.length > GITHUB_CHANGE_LIST_LIMIT) return refuse(`holds more than ${GITHUB_CHANGE_LIST_LIMIT} merged pull requests`);
  const numbers = new Set();
  let commitReads = 0;
  /** @type {GithubChangeMerge[]} */
  const copied = [];
  for (const raw of merges) {
    /** @type {Record<string, unknown>} */
    const merge = Object(raw);
    if (!githubHasExactKeys(raw, ['number', 'mergedAt', 'trace', 'deployedAt', 'commits', 'committedAt']) || !Array.isArray(merge.committedAt)) return refuse(fields);
    const committedAt = merge.committedAt;
    if (!githubEngineeringInstant(merge.mergedAt) || !(merge.deployedAt === null || githubEngineeringInstant(merge.deployedAt))
      || !committedAt.every(githubEngineeringInstant)) return refuse(notInstant);
    const mergedAt = /** @type {string} */ (merge.mergedAt);
    const deployedAt = /** @type {string|null} */ (merge.deployedAt);
    const trace = /** @type {GithubChangeMerge['trace']} */ (merge.trace);
    const commits = /** @type {GithubChangeMerge['commits']} */ (merge.commits);
    if (!githubIsCount(merge.number) || merge.number <= 0) return refuse('holds a pull request number that is not a positive whole number');
    if (committedAt.length > GITHUB_CHANGE_COMMIT_TIMES_LIMIT) return refuse('holds more commits for one pull request than a read keeps');
    const traced = trace === 'traced';
    if (!GITHUB_CHANGE_TRACES.includes(trace) || !(commits === null || GITHUB_CHANGE_COMMITS.includes(commits))
      || mergedAt > readAt || oldestPull === null || mergedAt < oldestPull
      || traced !== (deployedAt !== null) || traced !== (commits !== null) || (commits === 'read') !== (committedAt.length > 0)
      || (deployedAt !== null && (deployedAt < mergedAt || deployedAt > readAt))
      || (trace === 'outside-history') !== (deployments.capped && oldestDeployment !== null && mergedAt < oldestDeployment)
      || (trace === 'statuses-capped' && statusesCapped === 0)
      || (production === 0 && trace !== 'untraced' && trace !== 'outside-history')) return refuse(wrong);
    if (numbers.has(merge.number)) return refuse('lists the same pull request twice');
    numbers.add(merge.number);
    if (commits !== null && commits !== 'not-read') commitReads++;
    copied.push(/** @type {GithubChangeMerge} */ ({ number: merge.number, mergedAt, trace, deployedAt, commits, committedAt: committedAt.slice() }));
  }
  if (commitReads > GITHUB_CHANGE_COMMIT_READS_LIMIT) return refuse(`reads commits for more than ${GITHUB_CHANGE_COMMIT_READS_LIMIT} pull requests`);
  return { changes: { status: 'read', readAt,
    deployments: { read: deploymentsRead, capped: deployments.capped, oldestCreatedAt: oldestDeployment, production, statusesCapped },
    pulls: { read: pullsRead, capped: pulls.capped, oldestCreatedAt: oldestPull }, merges: copied,
    ...(copiedProduction ? { productionDeployments: copiedProduction } : {}) }, reason: '' };
}

// The review rounds the read counted for one pull request, copied, or the reason that refuses them. A count above 0
// needs a first response, and a pull request whose reviews were capped or whose author is unknown can only carry that
// same reason. An unknown count is never written with a first response or on a pull request whose evidence is `read`:
// the read withholds the first response with the count and names the refusal, or a draft-history refusal, as evidence.
// Runs after the pull request's dates and evidence are known to be valid.
/** @param {unknown} value @param {Record<string, unknown>} pull
 * @returns {{rounds: GithubReviewRounds, reason: ''}|{rounds: null, reason: string}} */
function githubReviewRoundsFrom(value, pull) {
  /** @type {Record<string, unknown>} */
  const rounds = Object(value);
  const wrong = { rounds: null, reason: 'holds a state or evidence value a review read never writes' };
  if (rounds.kind !== 'counted' && rounds.kind !== 'unknown') return wrong;
  if (!githubHasExactKeys(value, ['kind', rounds.kind === 'counted' ? 'rounds' : 'reason'])) {
    return { rounds: null, reason: 'has fields other than the ones a review read writes' };
  }
  const unknownFor = pull.evidence === 'reviews-capped' || pull.evidence === 'author-unknown' ? pull.evidence : null;
  if (rounds.kind === 'counted') {
    if (!githubIsCount(rounds.rounds) || rounds.rounds > GITHUB_ENGINEERING_REVIEW_LIMIT
      || (rounds.rounds > 0 && pull.firstResponseAt === null) || unknownFor) return wrong;
    return { rounds: { kind: 'counted', rounds: rounds.rounds }, reason: '' };
  }
  if (!GITHUB_REVIEW_ROUNDS_UNKNOWN.includes(/** @type {string} */ (rounds.reason)) || (unknownFor && rounds.reason !== unknownFor)
    || pull.firstResponseAt !== null || pull.evidence === 'read') return wrong;
  return { rounds: { kind: 'unknown', reason: /** @type {'reviews-capped'|'author-unknown'} */ (rounds.reason) }, reason: '' };
}

// The pull request review and deployment evidence of one member, as the review and deployment reads
// answer it or a Snapshot stored it, copied field by field so nothing else survives. The read's own
// `repositoryId` is accepted only when it is the member's, and never kept. A read carries `changes`; a
// Snapshot saved before deployments were read does not. A read's pull requests carry `reviewRounds`; one saved
// before review rounds were counted does not. `reason` completes "pull request and
// deployment evidence …" in the sentence that refuses the whole read or Snapshot.
/** @param {unknown} value @param {{id: string}} member
 * @returns {{flow: GithubEngineeringFlow, reason: ''}|{flow: null, reason: string}} */
function githubEngineeringFlowFrom(value, member) {
  /** @param {string} reason */
  const refuse = reason => ({ flow: null, reason });
  /** @type {Record<string, unknown>} */
  const flow = Object(value);
  const live = Object.hasOwn(flow, 'repositoryId');
  if (live && flow.repositoryId !== member.id) return refuse('names a different repository');
  const hasChanges = live || Object.hasOwn(flow, 'changes');
  if (!githubHasExactKeys(value, ['readAt', 'reviews', ...(hasChanges ? ['changes'] : []), ...(live ? ['repositoryId'] : [])])) {
    return refuse('has fields other than the ones a GitHub read writes');
  }
  /** @type {Record<string, unknown>} */
  const reviews = Object(flow.reviews);
  if (!githubEngineeringInstant(flow.readAt)) return refuse('holds a date that is not a valid instant');
  const readAt = flow.readAt;
  const checked = hasChanges ? githubEngineeringChangesFrom(flow.changes, live) : null;
  if (checked && !checked.changes) return refuse(checked.reason);
  const changes = checked ? { changes: checked.changes } : {};
  if (reviews.status === 'unavailable') {
    if (!githubHasExactKeys(reviews, ['status', 'reason', 'reset'])) return refuse('has fields other than the ones a review read writes');
    if (!(reviews.reset === null || githubEngineeringInstant(reviews.reset))) return refuse('holds a date that is not a valid instant');
    const reason = githubEngineeringReasonRecorded(/** @type {string} */ (reviews.reason));
    if (!GITHUB_ENGINEERING_UNAVAILABLE.includes(reason) || (reason !== 'budget' && reviews.reset !== null)) {
      return refuse('holds a state or evidence value a review read never writes');
    }
    return { flow: { readAt, reviews: { status: 'unavailable', reason: /** @type {'access'|'read-failed'|'request-cap'|'budget'} */ (reason),
      reset: /** @type {string|null} */ (reviews.reset) }, ...changes }, reason: '' };
  }
  if (reviews.status !== 'read') return refuse('holds a state or evidence value a review read never writes');
  if (!githubHasExactKeys(reviews, ['status', 'capped', 'oldestCreatedAt', 'pullRequests']) || !Array.isArray(reviews.pullRequests)) {
    return refuse('has fields other than the ones a review read writes');
  }
  if (typeof reviews.capped !== 'boolean') return refuse('holds a state or evidence value a review read never writes');
  const pulls = /** @type {unknown[]} */ (reviews.pullRequests);
  if (pulls.length > GITHUB_ENGINEERING_PULL_LIMIT) return refuse(`holds more than ${GITHUB_ENGINEERING_PULL_LIMIT} pull requests`);
  const ids = new Set();
  const numbers = new Set();
  /** @type {GithubEngineeringPull[]} */
  const copied = [];
  for (const raw of pulls) {
    /** @type {Record<string, unknown>} */
    const pull = Object(raw);
    const hasRounds = live || Object.hasOwn(pull, 'reviewRounds');
    if (!githubHasExactKeys(raw, ['id', 'number', 'state', 'createdAt', 'readyAt', 'firstResponseAt', 'returnedToDraft', 'mergedAt', 'closedAt', 'evidence',
      ...(hasRounds ? ['reviewRounds'] : [])])) {
      return refuse('has fields other than the ones a review read writes');
    }
    if (!githubEngineeringInstant(pull.createdAt) || ['readyAt', 'firstResponseAt', 'mergedAt', 'closedAt'].some(key => !(pull[key] === null || githubEngineeringInstant(pull[key])))) {
      return refuse('holds a date that is not a valid instant');
    }
    if (!githubIsCount(pull.number) || pull.number <= 0) return refuse('holds a pull request number that is not a positive whole number');
    if (!githubRepositoryNodeIdValid(pull.id) || !GITHUB_ENGINEERING_STATES.includes(/** @type {string} */ (pull.state))
      || typeof pull.returnedToDraft !== 'boolean' || !GITHUB_ENGINEERING_EVIDENCE.includes(/** @type {string} */ (pull.evidence))
      || !githubPullStateAgreesWithDates(pull) || !githubPullDatesInOrder(pull, readAt)) {
      return refuse('holds a state or evidence value a review read never writes');
    }
    const rounds = hasRounds ? githubReviewRoundsFrom(pull.reviewRounds, pull) : null;
    if (rounds && !rounds.rounds) return refuse(rounds.reason);
    if (ids.has(pull.id) || numbers.has(pull.number)) return refuse('lists the same pull request twice');
    ids.add(pull.id);
    numbers.add(pull.number);
    copied.push(/** @type {GithubEngineeringPull} */ ({ id: pull.id, number: pull.number, state: pull.state, createdAt: pull.createdAt,
      readyAt: pull.readyAt, firstResponseAt: pull.firstResponseAt, returnedToDraft: pull.returnedToDraft,
      mergedAt: pull.mergedAt, closedAt: pull.closedAt, evidence: pull.evidence, ...(rounds ? { reviewRounds: rounds.rounds } : {}) }));
  }
  const oldestCreatedAt = copied.length ? copied.reduce((oldest, pull) => pull.createdAt < oldest ? pull.createdAt : oldest, copied[0].createdAt) : null;
  if (reviews.oldestCreatedAt !== oldestCreatedAt) return refuse('holds an oldest pull request date that no pull request has');
  return { flow: { readAt, reviews: { status: 'read', capped: reviews.capped, oldestCreatedAt, pullRequests: copied }, ...changes }, reason: '' };
}

// The load a next action names: the repository load, or the Project load that read the repositories its items live in.
/** @param {{githubProject: unknown}} source @returns {'repository'|'Project'} */
const githubEngineeringLoadWord = source => source.githubProject ? 'Project' : 'repository';

// The repositories whose pull request review and deployment evidence the loaded source holds: a repository
// load's members, the repositories a Project's items live in, and none for any other source.
/** @param {{githubRepository: GithubRepositorySource|null, githubProject: {repositories: GithubProjectRepository[]}|null}} source
 * @returns {GithubEngineeringMember[]} */
function githubEngineeringMembers(source) {
  if (source.githubRepository) return githubRepositoryMembers(source.githubRepository);
  return source.githubProject ? source.githubProject.repositories : [];
}

// Binds the review and deployment evidence to the members it names, every one or none: the sentence that
// refuses it, or '' once each member holds its own. Entries bind by repository, never by position. `load` is
// the load the refusal asks for again.
/** @param {GithubEngineeringMember[]} members @param {unknown} entries @param {'repository'|'Project'} load @returns {string} */
function githubBindEngineeringFlow(members, entries, load) {
  /** @type {Record<string, unknown>[]} */
  const list = Array.isArray(entries) ? entries : [];
  const bound = members.map(member => list.find(entry => entry?.repositoryId === member.id));
  if (list.length !== members.length || bound.includes(undefined)) {
    const expected = load === 'Project' ? 'the Project’s repositories' : 'the selected repositories';
    return `GitHub returned pull request and deployment evidence for different repositories from ${expected}. Load the ${load} again.`;
  }
  /** @type {GithubEngineeringFlow[]} */
  const flows = [];
  for (const [i, member] of members.entries()) {
    const checked = githubEngineeringFlowFrom(bound[i], member);
    if (!checked.flow) return `GitHub’s pull request and deployment evidence ${checked.reason}. Load the ${load} again.`;
    flows.push(checked.flow);
  }
  members.forEach((member, i) => { member.engineeringFlow = flows[i]; });
  return '';
}

// What a read that failed past the issues records on every member: the evidence is unavailable, never absent.
// A repository load's member is dated by its own read; a Project's repository has none, so by `seenAt`, when the
// failure was seen.
/** @param {GithubEngineeringMember[]} members @param {string} seenAt */
function githubEngineeringFlowUnread(members, seenAt) {
  return members.map(member => ({ repositoryId: member.id, readAt: member.readAt ?? seenAt,
    reviews: { status: 'unavailable', reason: 'read-failed', reset: null },
    changes: { status: 'unavailable', reason: 'read-failed', reset: null, deploymentsMissing: [] } }));
}

/** @param {GithubRepositorySource} source @returns {GithubSingleRepositorySource[]} */
function githubRepositoryMembers(source) {
  return 'kind' in source ? source.repositories : [source];
}

// Preserve each single read's provenance; an aggregate has no singular repository identity.
/** @param {readonly {ciBudgetReset: string|null}[]} members @returns {string|null} */
function githubEarliestCiBudgetReset(members) {
  const resets = members.map(member => member.ciBudgetReset).filter(reset => reset !== null);
  return resets.length ? resets.reduce((a, b) => Date.parse(a) <= Date.parse(b) ? a : b) : null;
}

/** @param {unknown} input @returns {{outcome: string, reason: string, rawRows: RawIssueRow[], columns: string[], githubRepository: GithubRepositoriesSource|null}} */
function githubRepositoriesToSnapshot(input) {
  /** @type {Record<string, unknown>} */
  const payload = Object(input);
  /** @param {string} reason */
  const invalid = reason => ({ outcome: 'invalid', reason, rawRows: [], columns: [], githubRepository: null });
  if (!(githubHasExactKeys(input, ['reads']) || githubHasExactKeys(input, ['reads', 'qualityLimits'])) || !Array.isArray(payload.reads)
    || payload.reads.length < 2 || payload.reads.length > 100) {
    return invalid('GitHub returned an invalid combined repository read. Choose 2–100 repositories again. Your current dataset is unchanged.');
  }
  /** @type {GithubSingleRepositorySource[]} */
  const repositories = [];
  /** @type {RawIssueRow[]} */
  const rawRows = [];
  const repositoryIds = new Set();
  const names = new Set();
  const issueIds = new Set();
  const keys = new Set();
  const identities = { ids: new Map(), names: new Map() };
  let columns = GITHUB_REPOSITORY_COLUMNS.slice();
  for (const read of /** @type {unknown[]} */ (payload.reads)) {
    const mapped = githubRepositoryToSnapshot(read, true);
    const member = mapped.githubRepository;
    if (!member || mapped.outcome === 'invalid') return invalid(mapped.reason);
    const first = repositories[0];
    if (repositoryIds.has(member.id) || names.has(member.nameWithOwner.toLowerCase())
      || (first && (first.readAt !== member.readAt || JSON.stringify(first.ciPermissions) !== JSON.stringify(member.ciPermissions)
        || !githubSameMergedStage(first, member)))) {
      return invalid('GitHub returned conflicting repository provenance. Reload the repositories. Your current dataset is unchanged.');
    }
    for (const row of mapped.rawRows) {
      const source = /** @type {Record<string, unknown>} */ (row.github);
      if (issueIds.has(source.issueId) || keys.has(row['Issue key'])
        || (source.closingPrReviews !== null && !githubReviewRecordsValid(source.closingPrReviews, identities, true, true))) {
        return invalid('GitHub returned conflicting issue or pull request provenance. Reload the repositories. Your current dataset is unchanged.');
      }
      issueIds.add(source.issueId);
      keys.add(row['Issue key']);
    }
    repositoryIds.add(member.id);
    names.add(member.nameWithOwner.toLowerCase());
    repositories.push(member);
    rawRows.push(...mapped.rawRows);
    if (mapped.columns.length > columns.length) columns = mapped.columns;
  }
  const qualityLimits = Object.hasOwn(payload, 'qualityLimits') ? githubRepositoryQualityLimitsFrom(payload.qualityLimits, repositories) : [];
  if (!qualityLimits || !githubRepositoryQualityLimitsMatch(repositories, qualityLimits)) {
    return invalid('GitHub returned invalid optional repository limits. Reload the repositories. Your current dataset is unchanged.');
  }
  return { outcome: rawRows.length ? 'ok' : 'no-supported-issues',
    reason: rawRows.length ? '' : 'No issues are filed in these repositories. Choose other repositories. Your current dataset is unchanged.',
    rawRows, columns, githubRepository: { kind: 'repositories', repositories, repositoryCount: repositories.length,
      readAt: repositories[0].readAt, issueCount: rawRows.length, ciPermissions: repositories[0].ciPermissions,
      ciBudgetReset: githubEarliestCiBudgetReset(repositories),
      ...(qualityLimits.length ? { qualityLimits } : {}) } };
}

/** @param {readonly unknown[]} rawRows @param {(record: Record<string, unknown>) => boolean} predicate */
function githubCountPullRequests(rawRows, predicate) {
  const ids = new Set();
  for (const value of rawRows) {
    /** @type {Record<string, unknown>} */
    const row = Object(value);
    /** @type {Record<string, unknown>} */
    const source = Object(row.github);
    /** @type {unknown} */
    const reviews = source.closingPrReviews || [];
    // Callers have already validated the review inventory.
    for (const rawRecord of /** @type {Iterable<unknown>} */ (reviews)) {
      /** @type {Record<string, unknown>} */
      const record = Object(rawRecord);
      if (predicate(record)) ids.add(record.id);
    }
  }
  return ids.size;
}

// The merged pull requests whose revert references GitHub refused, each counted once however
// many cards and moves carry it.
/** @param {readonly unknown[]} rawRows */
function githubUnreadableRevertRefs(rawRows) {
  return githubCountPullRequests(rawRows, record => record.reverts === null);
}

// The merged pull requests whose references ran past the read, each counted once however many
// cards and moves carry it.
/** @param {readonly unknown[]} rawRows */
function githubCappedRevertRefs(rawRows) {
  return githubCountPullRequests(rawRows, record => record.revertsCapped === true);
}

// A live read sets the source's reset from these same verdicts, so a verdict with no reset is a corrupt
// Snapshot whose CI note would print the epoch. An absent reset is a source with no CI evidence, whose records
// hold no verdict to check.
/** @param {readonly unknown[]} rawRows @param {string|null|undefined} reset */
function githubBudgetVerdictLacksReset(rawRows, reset) {
  return reset === null && githubCountPullRequests(rawRows, record => Object(record.ci).kind === 'budgetexhausted') > 0;
}

// The installations read the CI evidence was taken under, rebuilt from its own fields, or null
// when it is not one Rust writes: the logins withholding the checks, the actions or the commit
// statuses grant, or the one reason the installations could not be read.
const GITHUB_CI_UNREADABLE_RE = /^(?:network-error|forbidden|bad-json|capped|http-\d{3}|rate-limited(?: (?:reset|retry)=\d+)?)$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
/** @param {unknown} input @param {boolean} allowRepositoryBudgetStop */
function githubCiPermissionsFrom(input, allowRepositoryBudgetStop = false) {
  /** @type {Record<string, unknown>} */
  const value = Object(input);
  if (githubHasExactKeys(value, ['unreadable'])) {
    return typeof value.unreadable === 'string' && (GITHUB_CI_UNREADABLE_RE.test(value.unreadable)
      || (allowRepositoryBudgetStop && value.unreadable === 'repository-budget-stopped')) ? { unreadable: value.unreadable } : null;
  }
  /** @param {unknown} list @returns {list is string[]} */
  const logins = list => Array.isArray(list) && list.every(login => typeof login === 'string' && GITHUB_LOGIN_RE.test(login));
  if (!githubHasExactKeys(value, ['checksMissing', 'actionsMissing', 'statusesMissing'])
    || !logins(value.checksMissing) || !logins(value.actionsMissing) || !logins(value.statusesMissing)) return null;
  return { checksMissing: value.checksMissing.slice(), actionsMissing: value.actionsMissing.slice(), statusesMissing: value.statusesMissing.slice() };
}

// ── A STORED PROJECT IS UNTRUSTED TOO ──────────────────────────────────────────────
// A snapshot blob outlives the app that wrote it and is as hostile as the API answer: it can
// be hand-edited, half-migrated, or written by a version that meant something else. The two
// halves of a GitHub dataset — the Project and the per-row source metadata — must both be
// there or both be absent, and every value must still be one GitHub could have returned.
// Anything else is REFUSED before normalizeRows: there is no silent fallback to reading the
// rows as Jira history, because that would quietly re-date and re-classify the whole board.
const GITHUB_STORED_REMEDY = ' Load the Project again from GitHub to rebuild it.';
const GITHUB_STORED_DATE_COLUMNS = ['Created', 'Resolved', 'Updated'];

// A stored `githubProject`, rebuilt field by field from our OWN constants, or null when the
// blob is not one. Rebuilt rather than adopted so an own `__proto__` or `constructor` key in
// the stored object cannot travel into `state`.
/** @param {unknown} input */
function githubProjectFromStored(input) {
  /** @type {Record<string, unknown>} */
  const value = Object(input);
  if (!input || typeof input !== 'object') return null;
  const hasPrecedence = Object.hasOwn(value, 'explicitLabelPrecedence');
  if (hasPrecedence && typeof value.explicitLabelPrecedence !== 'boolean') return null;
  if (!githubIsId(value.id) || !githubIsId(value.owner) || typeof value.title !== 'string') return null;
  if (!githubIsCount(value.number)) return null;
  if (value.statusFieldId != null && !githubIsId(value.statusFieldId)) return null;
  if (!Array.isArray(value.statusOptions) || !Array.isArray(value.exclusions) || !Array.isArray(value.missingFields)) return null;
  // A Project stored since revert and CI evidence was read carries the permission list and the
  // budget reset beside the revert counts; one stored before has none of the three, never a mix.
  const evidence = Object.hasOwn(value, 'ciPermissions');
  if (evidence !== Object.hasOwn(value, 'ciBudgetReset')) return null;
  // One saved before its merged pull requests were read is that pre-evidence shape, marked by exactly `true`.
  const mergedNotRead = Object.hasOwn(value, 'mergedNotRead');
  if (mergedNotRead && (value.mergedNotRead !== true || evidence)) return null;
  // One read before commit statuses has only the checks and actions lists, and saving it again
  // writes its unknown statuses list as null; either way the CI tile reads it as legacy rather
  // than as granted.
  /** @type {Record<string, unknown>} */
  const storedPermissions = Object(value.ciPermissions);
  const beforeStatuses = evidence && (githubHasExactKeys(value.ciPermissions, ['checksMissing', 'actionsMissing'])
    || (githubHasExactKeys(value.ciPermissions, ['checksMissing', 'actionsMissing', 'statusesMissing']) && storedPermissions.statusesMissing === null));
  const rebuilt = evidence ? githubCiPermissionsFrom(beforeStatuses ? { ...storedPermissions, statusesMissing: [] } : value.ciPermissions) : null;
  const ciPermissions = rebuilt && beforeStatuses ? { ...rebuilt, statusesMissing: null } : rebuilt;
  /** @type {{ciPermissions?: typeof ciPermissions, ciBudgetReset?: string|null}} */
  const evidenceFields = {};
  if (evidence) {
    if (!ciPermissions || (value.ciBudgetReset !== null && !githubIsResetInstant(value.ciBudgetReset))) return null;
    evidenceFields.ciPermissions = ciPermissions;
    evidenceFields.ciBudgetReset = value.ciBudgetReset;
  }
  // Exactly the history counts of its shape, each a whole number: a blob written before the
  // Status history was read has none, and one with a key we never write is not ours.
  const counts = evidence ? GITHUB_HISTORY_COUNTS : GITHUB_LEGACY_HISTORY_COUNTS;
  /** @type {Record<string, unknown>} */
  const storedHistory = Object(value.history);
  if (!value.history || typeof value.history !== 'object'
    || Object.keys(storedHistory).length !== counts.length
    || !counts.every(k => Object.prototype.hasOwnProperty.call(storedHistory, k)
      && githubIsCount(storedHistory[k]))) return null;
  // Object.fromEntries cannot carry key names: every key comes from the constant.
  const history = /** @type {GithubProjectHistory} */ (Object.fromEntries(counts.map(k => [k, /** @type {number} */ (storedHistory[k]) ])));
  const statusOptions = [];
  for (const rawOption of /** @type {unknown[]} */ (value.statusOptions)) {
    /** @type {Record<string, unknown>} */
    const option = Object(rawOption);
    if (!rawOption || !githubIsId(option.id) || !githubIsId(option.name)) return null;
    statusOptions.push({ id: option.id, name: option.name });
  }
  if (value.exclusions.length !== GITHUB_EXCLUSION_CLASSES.length) return null;
  const exclusions = [];
  for (let i = 0; i < GITHUB_EXCLUSION_CLASSES.length; i++) {
    /** @type {unknown} */
    const entry = value.exclusions[i];
    /** @type {Record<string, unknown>} */
    const stored = Object(entry);
    const cls = GITHUB_EXCLUSION_CLASSES[i];
    if (!entry || stored.kind !== cls.kind || !githubIsCount(stored.count)) return null;
    exclusions.push({ kind: cls.kind, count: stored.count, reason: cls.reason });
  }
  const missingFields = [];
  for (const entry of /** @type {unknown[]} */ (value.missingFields)) {
    /** @type {Record<string, unknown>} */
    const stored = Object(entry);
    if (!entry || typeof stored.field !== 'string' || !GITHUB_MISSING_FIELDS.has(stored.field) || !githubIsCount(stored.count) || stored.count === 0) return null;
    missingFields.push({ field: stored.field, count: stored.count, reason: GITHUB_MISSING_FIELDS.get(stored.field) });
  }
  // The repositories its review and deployment evidence was read for, each once under one id and one name.
  // A Project saved before they were kept has no list; githubStoredSource then takes them from its rows.
  /** @type {GithubProjectRepository[]} */
  const repositories = [];
  if (Object.hasOwn(value, 'repositories')) {
    if (!Array.isArray(value.repositories)) return null;
    for (const entry of /** @type {unknown[]} */ (value.repositories)) {
      /** @type {Record<string, unknown>} */
      const stored = Object(entry);
      const hasFlow = Object.hasOwn(stored, 'engineeringFlow');
      if (!githubHasExactKeys(entry, ['id', 'nameWithOwner', ...(hasFlow ? ['engineeringFlow'] : [])])
        || !githubIsId(stored.id) || !githubIsId(stored.nameWithOwner)
        || repositories.some(known => known.id === stored.id || known.nameWithOwner === stored.nameWithOwner)) return null;
      const engineering = hasFlow ? githubEngineeringFlowFrom(stored.engineeringFlow, { id: stored.id }) : null;
      if (engineering && !engineering.flow) return null;
      repositories.push({ id: stored.id, nameWithOwner: stored.nameWithOwner, ...(engineering ? { engineeringFlow: engineering.flow } : {}) });
    }
  }
  /** @type {{id: string, owner: string, number: number, title: string, explicitLabelPrecedence: boolean, statusFieldId: string|null,
   * statusOptions: {id: string, name: string}[], exclusions: {kind: string, count: number, reason: string}[],
   * missingFields: {field: string, count: number, reason: string|undefined}[], history: GithubProjectHistory,
   * repositories: GithubProjectRepository[], ciPermissions?: typeof ciPermissions,
   * ciBudgetReset?: string|null, mergedNotRead?: true, legacyLabelDefaults?: boolean, continuation?: GithubContinuationEvidence}} */
  const project = {
    id: value.id, owner: value.owner, number: value.number, title: value.title,
    explicitLabelPrecedence: hasPrecedence && value.explicitLabelPrecedence === true,
    statusFieldId: value.statusFieldId == null ? null : value.statusFieldId,
    statusOptions, exclusions, missingFields, history, repositories,
    ...evidenceFields,
  };
  if (mergedNotRead) project.mergedNotRead = true;
  if (value.legacyLabelDefaults === true) project.legacyLabelDefaults = true;
  if (Object.hasOwn(value, 'continuation')) {
    if (!githubHasExactKeys(value.continuation, ['attachment', 'targetEvidence'])) return null;
    /** @type {Record<string, unknown>} */
    const retained = Object(value.continuation);
    const attachment = githubContinuationFrom(retained.attachment);
    const targetEvidence = githubContinuationEvidenceFromStored(retained.targetEvidence);
    if (!attachment.valid || !targetEvidence || targetEvidence.projectId !== project.id
      || targetEvidence.owner !== project.owner || targetEvidence.number !== project.number
      || targetEvidence.statusField.id !== project.statusFieldId
      || JSON.stringify(targetEvidence.statusField.options) !== JSON.stringify(project.statusOptions)) return null;
    project.continuation = { attachment: attachment.value, targetEvidence };
  }
  return project;
}

// Stored continuation evidence has one whitelisted shape, independent of native-only fields.
/** @param {unknown} input @returns {GithubContinuationTarget|null} */
function githubContinuationEvidenceFromStored(input) {
  if (!githubHasExactKeys(input, ['projectId', 'owner', 'number', 'statusField', 'items'])) return null;
  /** @type {Record<string, unknown>} */
  const value = Object(input);
  if (!Array.isArray(value.items)) return null;
  const items = [];
  for (const raw of /** @type {unknown[]} */ (value.items)) {
    if (!githubHasExactKeys(raw, ['id', 'createdAt', 'isArchived', 'status', 'renamedTail', 'unrecordedStatus', 'issue'])) return null;
    /** @type {Record<string, unknown>} */
    const item = Object(raw);
    /** @type {Record<string, unknown>} */
    const issue = Object(item.issue);
    if (!githubHasExactKeys(item.issue, ['id', 'number', 'repositoryId', 'createdAt', 'state', 'stateReason', 'closedAt', 'statusEvents', 'membershipEvents'])
      || !Array.isArray(issue.statusEvents) || !Array.isArray(issue.membershipEvents)
      || !issue.statusEvents.every(event => githubHasExactKeys(event, ['createdAt', 'previousStatus', 'status', 'wasAutomated']))
      || !issue.membershipEvents.every(event => githubHasExactKeys(event, ['kind', 'createdAt']))) return null;
    items.push({ ...item, itemType: 'ISSUE', contentType: 'Issue' });
  }
  return githubContinuationTargetEvidence({ ...value, items });
}

// Rebuild only the ordinary reader's input, preserving raw unavailable scalar evidence.
/** @param {GithubProjectSource} project @param {Map<string, Record<string, unknown>[]>} cards
 * @returns {GithubProjectConversion|null} */
function githubRebuildStoredContinuation(project, cards) {
  const continuation = project.continuation;
  if (!continuation) return null;
  const evidence = continuation.targetEvidence;
  const byIssue = new Map([...cards.values()].map(rows => [Object(rows[0].github).issueId, rows[0]]));
  if (byIssue.size !== evidence.items.length) return null;
  const items = [];
  for (const item of evidence.items) {
    const row = byIssue.get(item.issue.id);
    if (!row) return null;
    /** @type {Record<string, unknown>} */
    const src = Object(row.github);
    const key = String(row['Issue key']);
    const repository = key.slice(0, key.lastIndexOf('#'));
    const labels = Object.keys(row).filter(key => /^Labels(?:_\d+)?$/.test(key)).map(key => row[key]);
    items.push({ ...item, itemType: 'ISSUE', contentType: 'Issue', issue: { ...item.issue,
      title: row.Summary, repository, updatedAt: row.Updated, issueType: row['Issue Type'],
      labels, labelEvents: src.labelEvents, subIssueCount: src.subIssueCount,
      foreignProjectEvents: 0,
      closingPrs: src.closingPrsUnreadable ? null : { mergedAt: src.closingPrMergedAt, capped: src.closingPrsCapped, reviews: src.closingPrReviews },
    } });
  }
  // The evidence keys only where the stored Project holds them, so one saved before its merged pull requests
  // were read rebuilds as that shape.
  const readEvidence = Object.hasOwn(project, 'ciPermissions') ? {
    unreadableRevertRefs: project.history.unreadableRevertRefs, revertRefsCapped: project.history.revertRefsCapped,
    ciPermissions: project.ciPermissions, ciBudgetReset: project.ciBudgetReset,
  } : {};
  return githubProjectToSnapshot({ ...evidence, title: project.title, items,
    foreignProjectEvents: project.history.foreignProjectEvents,
    unreadableClosingPrs: project.history.unreadableClosingPrs, closingPrsCapped: project.history.closingPrsCapped,
    ...readEvidence,
  }, continuation.attachment);
}

// A shared stop belongs to this exact selection and operation, never to filtered rows.
/** @param {unknown} input @param {GithubSingleRepositorySource[]} repositories @returns {GithubRepositoryQualityLimit[]|null} */
function githubRepositoryQualityLimitsFrom(input, repositories) {
  if (!Array.isArray(input) || !input.length || input.length > repositories.length) return null;
  const stages = ['permissions', 'merged-pulls', 'pull-details', 'ci'];
  let previousMember = -1;
  /** @type {GithubRepositoryQualityLimit[]} */
  const limits = [];
  for (const raw of /** @type {unknown[]} */ (input)) {
    /** @type {Record<string, unknown>} */
    const limit = Object(raw);
    const memberIndex = repositories.findIndex(member => member.id === limit.repositoryId);
    if (!githubHasExactKeys(raw, ['repositoryId', 'reason', 'stages', 'reset', 'retryAfterSeconds'])
      || memberIndex <= previousMember || !['request-cap', 'reserve', 'rate-limit', 'budget-unreadable'].includes(/** @type {string} */ (limit.reason))
      || !Array.isArray(limit.stages) || !limit.stages.length
      || [...limit.stages].some((stage, i, list) => !stages.includes(stage) || (i > 0 && stages.indexOf(stage) <= stages.indexOf(list[i - 1])))
      || (limit.reset !== null && !githubIsResetInstant(limit.reset))
      || (limit.retryAfterSeconds !== null && !githubIsCount(limit.retryAfterSeconds))
      || (['request-cap', 'budget-unreadable'].includes(/** @type {string} */ (limit.reason)) && (limit.reset !== null || limit.retryAfterSeconds !== null))
      || (limit.reason === 'reserve' && limit.retryAfterSeconds !== null)) return null;
    const first = limits[0];
    if (first && (first.reason !== limit.reason || first.reset !== limit.reset || first.retryAfterSeconds !== limit.retryAfterSeconds)) return null;
    previousMember = memberIndex;
    limits.push(/** @type {GithubRepositoryQualityLimit} */ (limit));
  }
  return limits;
}

/** @param {GithubSingleRepositorySource[]} repositories @param {GithubRepositoryQualityLimit[]} limits */
function githubRepositoryQualityLimitsMatch(repositories, limits) {
  const permissionsStopped = repositories.some(member => member.ciPermissions.unreadable === 'repository-budget-stopped');
  return repositories.every(member => {
    const limit = limits.find(entry => entry.repositoryId === member.id);
    const permissionsStage = !!limit?.stages.includes('permissions');
    const mergedStage = !!limit?.stages.includes('merged-pulls');
    const merged = member.mergedPullRequests;
    return permissionsStage === permissionsStopped
      && (member.ciPermissions.unreadable === 'repository-budget-stopped') === permissionsStopped
      && (merged.kind !== 'unavailable' || merged.reason !== 'budget' || mergedStage)
      && (!mergedStage || (merged.kind === 'read' ? merged.capped : merged.kind === 'unavailable' && merged.reason === 'budget'));
  });
}

// The merged answer for a dataset that holds a first-stage read, as the apply needs it, or null when any part
// of it is malformed or the dataset is not at the first stage. Nothing is changed here.
/** @param {unknown} answer @param {{rawRows: readonly RawIssueRow[], githubRepository: GithubRepositorySource}} dataset */
function githubRepositoryMergedAnswerFrom(answer, dataset) {
  const source = dataset.githubRepository;
  const members = githubRepositoryMembers(source);
  /** @type {Record<string, unknown>} */
  const payload = Object(answer);
  if (!githubHasExactKeys(answer, ['repositories', 'qualityLimits', 'updates'])
    || !Array.isArray(payload.repositories) || !Array.isArray(payload.qualityLimits)
    || members.some(member => member.mergedPullRequests.kind !== 'notread')) return null;
  /** @type {Map<string, {mergedPullRequests: GithubSingleRepositorySource['mergedPullRequests'], ciBudgetReset: string|null}>} */
  const summaries = new Map();
  for (const entry of /** @type {Record<string, unknown>[]} */ (payload.repositories)) {
    if (!githubHasExactKeys(entry, ['repositoryId', 'mergedPullRequests', 'ciBudgetReset']) || summaries.has(/** @type {string} */ (entry.repositoryId))
      || !members.some(member => member.id === entry.repositoryId)
      || !githubRepositoryMergedSummaryValid(entry.mergedPullRequests, true)
      || !(entry.ciBudgetReset === null || githubIsResetInstant(entry.ciBudgetReset))) return null;
    summaries.set(/** @type {string} */ (entry.repositoryId), { mergedPullRequests: entry.mergedPullRequests, ciBudgetReset: entry.ciBudgetReset });
  }
  if (summaries.size !== members.length) return null;
  const limits = /** @type {GithubRepositoryQualityLimit[]} */ (payload.qualityLimits);
  if (limits.length && (!('kind' in source) || !githubRepositoryQualityLimitsFrom(limits, members))) return null;
  const afterwards = members.map(member => ({ ...member, mergedPullRequests: /** @type {NonNullable<ReturnType<typeof summaries.get>>} */ (summaries.get(member.id)).mergedPullRequests }));
  if (!githubRepositoryQualityLimitsMatch(afterwards, limits)) return null;
  const evidence = githubReviewEvidenceUpdatesFrom(payload.updates, dataset.rawRows);
  return evidence && { source, members, summaries, limits, ...evidence };
}

// The closing records the rows hold, by id, each with the merged answer's one evidence update for it, or null when
// an update is malformed, names a record not held or one named before, or a held record has none.
/** @param {unknown} answerUpdates @param {readonly RawIssueRow[]} rawRows */
function githubReviewEvidenceUpdatesFrom(answerUpdates, rawRows) {
  if (!Array.isArray(answerUpdates)) return null;
  /** @type {Map<string, GithubReviewRecord[]>} */
  const held = new Map();
  for (const row of rawRows) {
    for (const record of /** @type {GithubReviewRecord[]} */ (/** @type {GithubQualityMetadata} */ (row.github).closingPrReviews ?? [])) {
      held.set(record.id, [...held.get(record.id) ?? [], record]);
    }
  }
  /** @type {Map<string, Record<string, unknown>>} */
  const updates = new Map();
  for (const update of /** @type {Record<string, unknown>[]} */ (answerUpdates)) {
    const records = githubHasExactKeys(update, ['id', 'reverts', 'revertsCapped', 'ci']) ? held.get(/** @type {string} */ (update.id)) : undefined;
    if (!records || updates.has(/** @type {string} */ (update.id)) || !githubReviewEvidenceValid({ ...records[0], ...update }, true)) return null;
    updates.set(/** @type {string} */ (update.id), update);
  }
  return updates.size === held.size ? { held, updates } : null;
}

/** @param {NonNullable<ReturnType<typeof githubReviewEvidenceUpdatesFrom>>} evidence */
function githubApplyReviewEvidence({ held, updates }) {
  for (const [id, records] of held) {
    const { reverts, revertsCapped, ci } = /** @type {Record<string, unknown>} */ (updates.get(id));
    for (const record of records) Object.assign(record, { reverts, revertsCapped, ci });
  }
}

// One synchronous run, so the page never holds some members' summaries or some records' evidence without the rest.
/** @param {NonNullable<ReturnType<typeof githubRepositoryMergedAnswerFrom>>} checked */
function githubApplyMergedAnswer({ source, members, summaries, limits, held, updates }) {
  githubApplyReviewEvidence({ held, updates });
  for (const member of members) Object.assign(member, summaries.get(member.id));
  if ('kind' in source) {
    source.ciBudgetReset = githubEarliestCiBudgetReset(members);
    if (limits.length) source.qualityLimits = limits;
    else delete source.qualityLimits;
  }
}

// The merged answer for a Project committed from its card history, as the apply needs it, or null when any part of
// it is malformed, names another Project, or the Project already holds its merged pull requests. Nothing is changed here.
/** @param {unknown} answer @param {{rawRows: readonly RawIssueRow[], githubProject: GithubProjectSource}} dataset */
function githubProjectMergedAnswerFrom(answer, dataset) {
  const project = dataset.githubProject;
  /** @type {Record<string, unknown>} */
  const payload = Object(answer);
  if (!githubHasExactKeys(answer, ['projectId', 'ciPermissions', 'updates'])
    || payload.projectId !== project.id || project.mergedNotRead !== true) return null;
  const ciPermissions = githubCiPermissionsFrom(payload.ciPermissions);
  const evidence = ciPermissions && githubReviewEvidenceUpdatesFrom(payload.updates, dataset.rawRows);
  return evidence && { project, ciPermissions, rawRows: dataset.rawRows, ...evidence };
}

// One synchronous run, so the page never holds some records' evidence without the Project's revert totals and CI
// permissions, which are counted from the records afterwards as a full read counts them.
/** @param {NonNullable<ReturnType<typeof githubProjectMergedAnswerFrom>>} checked */
function githubApplyProjectMergedAnswer({ project, ciPermissions, rawRows, held, updates }) {
  githubApplyReviewEvidence({ held, updates });
  delete project.mergedNotRead;
  project.ciPermissions = ciPermissions;
  project.ciBudgetReset = null;
  project.history.unreadableRevertRefs = githubUnreadableRevertRefs(rawRows);
  project.history.revertRefsCapped = githubCappedRevertRefs(rawRows);
}

const GITHUB_REPOSITORY_PERMISSIONS_STOPPED ='Optional checks are unavailable because the combined read stopped before permissions could be checked.';
/** @param {GithubRepositoryQualityLimit} limit */
function githubRepositoryQualityLimitNote(limit) {
  const reasons = {
    'request-cap': 'The combined read reached its 100-request cap.',
    reserve: "GitHub's shared request reserve stopped optional checks.",
    'rate-limit': 'A GitHub rate limit stopped optional checks.',
    'budget-unreadable': "GitHub's remaining request budget could not be read.",
  };
  const stages = { permissions: 'permissions', 'merged-pulls': 'merged pull requests', 'pull-details': 'pull request details', ci: 'continuous integration' };
  const timing = [limit.reset ? `Reload after ${new Date(limit.reset).toLocaleString()}.` : '',
    limit.retryAfterSeconds !== null ? `Wait at least ${limit.retryAfterSeconds} seconds before reloading.` : ''].filter(Boolean).join(' ');
  const action = limit.reason === 'request-cap' ? 'Select fewer repositories and reload.'
    : timing || 'Retry later.';
  return `${reasons[limit.reason]} Unfinished checks: ${limit.stages.map(stage => stages[stage]).join(', ')}. ${action}`;
}

// A stored repository keeps exactly the mapper's current-state inputs. Refuse before the
// commit so corrupt evidence cannot silently become Jira rows or overwrite the loaded view.
/** @param {unknown} input @returns {{project: null, repository: GithubRepositorySource|null, refusal: string}} */
function githubStoredRepositorySource(input) {
  /** @type {Record<string, unknown>} */
  const live = Object(input);
  /** @type {Record<string, unknown>} */
  const value = Object(live.githubRepository);
  if (value.kind !== 'repositories') return githubStoredSingleRepositorySource(input);
  /** @param {string} cause */
  const refuse = cause => ({ project: null, repository: null,
    refusal: cause + ' Load the repositories again from GitHub to rebuild them.' });
  if (!(githubHasExactKeys(value, ['kind', 'repositories', 'repositoryCount', 'readAt', 'issueCount', 'ciPermissions', 'ciBudgetReset'])
    || githubHasExactKeys(value, ['kind', 'repositories', 'repositoryCount', 'readAt', 'issueCount', 'ciPermissions', 'ciBudgetReset', 'qualityLimits']))
    || !Array.isArray(value.repositories) || !githubIsCount(value.repositoryCount)
    || value.repositoryCount < 2 || value.repositoryCount > 100 || value.repositoryCount !== value.repositories.length
    || !Array.isArray(live.rawRows) || !live.rawRows.length || value.issueCount !== live.rawRows.length) {
    return refuse('its stored repository membership or issue count is invalid.');
  }
  /** @type {unknown[]} */
  const rows = live.rawRows;
  const identities = { ids: new Map(), names: new Map() };
  const issueIds = new Set();
  const keys = new Set();
  const repositoryIds = new Set();
  const names = new Set();
  /** @type {GithubSingleRepositorySource[]} */
  const repositories = [];
  let rowCount = 0;
  let columns = GITHUB_REPOSITORY_COLUMNS.slice();
  for (const marker of /** @type {unknown[]} */ (value.repositories)) {
    /** @type {Record<string, unknown>} */
    const member = Object(marker);
    const memberRows = rows.filter(row => Object(Object(row).github).repositoryId === member.id);
    const maxLabels = Math.max(0, ...memberRows.map(row => Object.keys(Object(row)).filter(key => key.startsWith('Labels_')).length));
    const memberColumns = [...GITHUB_REPOSITORY_COLUMNS, ...Array.from({ length: maxLabels }, (_, i) => `Labels_${i + 1}`)];
    const checked = githubStoredSingleRepositorySource({ ...live, githubRepository: marker, rawRows: memberRows, columns: memberColumns },
      true, identities, issueIds, keys, true);
    if (!checked.repository) return refuse(checked.refusal);
    const source = checked.repository;
    if (repositoryIds.has(source.id) || names.has(source.nameWithOwner.toLowerCase())
      || source.readAt !== value.readAt || JSON.stringify(source.ciPermissions) !== JSON.stringify(githubCiPermissionsFrom(value.ciPermissions, true))
      || (repositories.length && !githubSameMergedStage(repositories[0], source))) {
      return refuse('its stored repository provenance disagrees between members.');
    }
    repositoryIds.add(source.id);
    names.add(source.nameWithOwner.toLowerCase());
    repositories.push(source);
    rowCount += memberRows.length;
    if (memberColumns.length > columns.length) columns = memberColumns;
  }
  if (rowCount !== rows.length || !Array.isArray(live.columns) || live.columns.length !== columns.length
    || live.columns.some((column, i) => column !== columns[i])) {
    return refuse('its stored repository rows or columns do not match its members.');
  }
  const ciBudgetReset = githubEarliestCiBudgetReset(repositories);
  if (value.ciBudgetReset !== ciBudgetReset) return refuse('its stored repository budget reset disagrees with its members.');
  const qualityLimits = Object.hasOwn(value, 'qualityLimits') ? githubRepositoryQualityLimitsFrom(value.qualityLimits, repositories) : [];
  if (!qualityLimits || !githubRepositoryQualityLimitsMatch(repositories, qualityLimits)) return refuse('its stored optional repository limits are invalid.');
  return { project: null, repository: { kind: 'repositories', repositories, repositoryCount: value.repositoryCount,
    readAt: repositories[0].readAt, issueCount: rowCount, ciPermissions: repositories[0].ciPermissions, ciBudgetReset, ...(qualityLimits.length ? { qualityLimits } : {}) }, refusal: '' };
}

/** @param {unknown} input @param {boolean} allowEmpty @param {GithubReviewIdentities} identities
 * @param {Set<unknown>} issueIds @param {Set<unknown>} keys @param {boolean} allowRepositoryBudgetStop
 * @returns {{project: null, repository: GithubSingleRepositorySource|null, refusal: string}} */
function githubStoredSingleRepositorySource(input, allowEmpty = false, identities = { ids: new Map(), names: new Map() }, issueIds = new Set(), keys = new Set(), allowRepositoryBudgetStop = false) {
  /** @type {Record<string, unknown>} */
  const live = Object(input);
  /** @param {string} cause */
  const refuse = cause => ({ project: null, repository: null,
    refusal: cause + ' Load the repository again from GitHub to rebuild it.' });
  /** @type {Record<string, unknown>} */
  const value = Object(live.githubRepository);
  if (live.githubProject != null) return refuse('it names both a GitHub Project and a repository.');
  if (live.liveBoardConfig != null) return refuse('it names a repository but carries a Jira board configuration.');
  const memberKeys = ['id', 'installationId', 'nameWithOwner', 'readAt', 'issueCount', 'ciPermissions', 'ciBudgetReset', 'mergedPullRequests'];
  if (!(githubHasExactKeys(live.githubRepository, memberKeys) || githubHasExactKeys(live.githubRepository, [...memberKeys, 'engineeringFlow']))
    || !githubRepositoryNodeIdValid(value.id) || !githubIsCount(value.installationId) || value.installationId <= 0
    || !githubRepositoryNameValid(value.nameWithOwner) || !githubBlockedInstantValid(value.readAt)
    || !Array.isArray(live.rawRows) || (!allowEmpty && !live.rawRows.length) || value.issueCount !== live.rawRows.length) {
    return refuse('its stored repository identity or issue count is invalid.');
  }
  const ciPermissions = githubCiPermissionsFrom(value.ciPermissions, allowRepositoryBudgetStop);
  if (!ciPermissions || (value.ciBudgetReset !== null && !githubIsResetInstant(value.ciBudgetReset))
    || !githubRepositoryMergedSummaryValid(value.mergedPullRequests, allowRepositoryBudgetStop, true)) {
    return refuse('its stored repository permissions or merged pull request summary is invalid.');
  }
  const engineering = Object.hasOwn(value, 'engineeringFlow') ? githubEngineeringFlowFrom(value.engineeringFlow, { id: value.id }) : null;
  if (engineering && !engineering.flow) return refuse(`its stored pull request and deployment evidence ${engineering.reason}.`);
  let maxLabels = 0;
  for (const storedRow of /** @type {unknown[]} */ (live.rawRows)) {
    if (!storedRow || typeof storedRow !== 'object' || Array.isArray(storedRow)) return refuse('its stored repository issue is not an object.');
    /** @type {Record<string, unknown>} */
    const row = Object(storedRow);
    const labelCount = Object.keys(row).filter(key => key.startsWith('Labels_')).length;
    const labels = Array.from({ length: labelCount }, (_, i) => `Labels_${i + 1}`);
    if (!githubHasExactKeys(row, [...GITHUB_REPOSITORY_COLUMNS, ...labels, 'github'])
      || [...GITHUB_REPOSITORY_COLUMNS, ...labels].some(key => typeof row[key] !== 'string')
      || new Set([row.Labels, ...labels.map(key => row[key])]).size !== labelCount + 1 || row.Status !== '') {
      return refuse('its stored repository columns, text or labels are invalid.');
    }
    maxLabels = Math.max(maxLabels, labelCount);
    const prefix = `${value.nameWithOwner}#`;
    // The exact column/text gate above has checked this cell.
    const issueKey = /** @type {string} */ (row['Issue key']);
    const number = issueKey.startsWith(prefix) ? issueKey.slice(prefix.length) : '';
    /** @type {Record<string, unknown>} */
    const src = Object(row.github);
    if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)) || keys.has(row['Issue key'])
      || !githubHasExactKeys(row.github, ['sourceKind', 'issueId', 'repositoryId', 'state', 'stateReason', 'subIssueCount',
        'closingPrMergedAt', 'closingPrReviews', 'closingPrsUnreadable', 'closingPrsCapped'])
      || src.sourceKind !== 'repository' || !githubRepositoryNodeIdValid(src.issueId) || issueIds.has(src.issueId)
      || src.repositoryId !== value.id || !GITHUB_ISSUE_STATES.includes(src.state)
      || !(src.stateReason === null || GITHUB_STATE_REASONS.includes(src.stateReason)) || !githubIsCount(src.subIssueCount)) {
      return refuse('its stored repository issue identity or native state is invalid.');
    }
    if (!githubBlockedInstantValid(row.Created) || !githubBlockedInstantValid(row.Updated)
      || (src.state === 'OPEN' ? row.Resolved !== '' || row.Resolution !== ''
        : !githubBlockedInstantValid(row.Resolved) || Date.parse(row.Resolved) < Date.parse(row.Created)
          || row.Resolution !== (src.stateReason || 'CLOSED'))) {
      return refuse('its stored repository issue dates or closure are invalid.');
    }
    const closing = { mergedAt: src.closingPrMergedAt, reviews: src.closingPrReviews, capped: src.closingPrsCapped };
    if (typeof src.closingPrsUnreadable !== 'boolean' || typeof src.closingPrsCapped !== 'boolean'
      || (src.closingPrsUnreadable
        ? src.closingPrMergedAt !== null || src.closingPrReviews !== null || src.closingPrsCapped
        : !githubClosingPrsValid(closing, identities, true) || !githubRepositoryEvidenceStageValid(value.mergedPullRequests, closing.reviews))) {
      return refuse('its stored repository closing pull request evidence is invalid.');
    }
    keys.add(row['Issue key']);
    issueIds.add(src.issueId);
  }
  if (githubBudgetVerdictLacksReset(live.rawRows, value.ciBudgetReset)) {
    return refuse('its stored CI budget reset disagrees with its pull request verdicts.');
  }
  const columns = [...GITHUB_REPOSITORY_COLUMNS, ...Array.from({ length: maxLabels }, (_, i) => `Labels_${i + 1}`)];
  if (!Array.isArray(live.columns) || live.columns.length !== columns.length
    || live.columns.some((column, i) => column !== columns[i])) {
    return refuse('its stored columns are not the ones a repository read writes.');
  }
  const merged = value.mergedPullRequests;
  const mergedPullRequests = merged.kind === 'read'
    ? { kind: merged.kind, readCount: merged.readCount, totalCount: merged.totalCount, unlinkedCount: merged.unlinkedCount, capped: merged.capped }
    : merged.kind === 'notread' ? { kind: merged.kind } : { kind: merged.kind, reason: merged.reason };
  const repository = { id: value.id, installationId: value.installationId, nameWithOwner: value.nameWithOwner,
    readAt: value.readAt, issueCount: value.issueCount, ciPermissions, ciBudgetReset: value.ciBudgetReset, mergedPullRequests,
    ...(engineering ? { engineeringFlow: engineering.flow } : {}) };
  return { project: null, repository, refusal: '' };
}

// The GitHub half of a stored live blob: { project, refusal, repository? }. `repository` is
// present for a repository read and absent for a Project or Jira read. `refusal` is '' when the
// blob can be trusted, otherwise the sentence the restore refuses with — never blank, and always
// naming the way back.
/** @param {unknown} input @returns {{project: GithubProjectSource|null, repository?: GithubRepositorySource|null, refusal: string}} */
function githubStoredSource(input) {
  /** @type {Record<string, unknown>} */
  const live = Object(input);
  /** @type {unknown[]} */
  const rawRows = Array.isArray(live.rawRows) ? live.rawRows : [];
  if (live.githubRepository != null || rawRows.some(row => {
    /** @type {Record<string, unknown>} */
    const cells = Object(row);
    /** @type {Record<string, unknown>} */
    const source = Object(cells.github);
    return source.sourceKind === 'repository';
  })) {
    return githubStoredRepositorySource(live);
  }
  const sourced = rawRows.filter(row => {
    /** @type {Record<string, unknown>} */
    const cells = Object(row);
    return row && typeof row === 'object' && cells.github != null;
  });
  /** @param {string} cause */
  const refuse = cause => ({ project: null, refusal: cause + GITHUB_STORED_REMEDY });
  if (live.githubProject == null) {
    return sourced.length ? refuse('its rows name a GitHub Project the snapshot no longer carries.') : { project: null, refusal: '' };
  }
  // Read as an empty list, a non-array would pass every per-row rule by having no rows to
  // break them, and the original value would still reach normalizeRows.
  if (!Array.isArray(live.rawRows)) return refuse('it names a GitHub Project but its rows are not a list.');
  // Keep both transition-bearing column lists: Projects saved before parent capture have no
  // Parent key column, while nine-column snapshots have no Status history to rebuild.
  const legacyColumns = GITHUB_READ_COLUMNS.filter(column => column !== 'Parent key');
  /** @param {string[]} columns */
  const matchesColumns = columns => Array.isArray(live.columns) && live.columns.length === columns.length
    && live.columns.every((column, i) => column === columns[i]);
  const hasParent = matchesColumns(GITHUB_READ_COLUMNS);
  if (!hasParent && !matchesColumns(legacyColumns)) {
    return refuse('its stored columns are not the ones a GitHub Project read writes.');
  }
  const project = githubProjectFromStored(live.githubProject);
  if (!project) return refuse('its stored GitHub Project details are not the ones GitHub returns.');
  if (sourced.length !== rawRows.length) return refuse('it names a GitHub Project its rows no longer carry.');
  // A board config would seed a Jira board workflow over the Project's own Status options.
  if (live.liveBoardConfig != null) return refuse('it names a GitHub Project but carries a Jira board configuration.');
  /** @type {Map<string, Record<string, unknown>[]>} */
  const cards = new Map();   // trimmed Issue key → its rows, grouped exactly as normalizeRows groups them
  const reviewIdentities = { ids: new Map(), names: new Map() };
  // A legacy or merged-not-read Project's records carry no evidence; an evidence Project's may still owe a CI verdict.
  const evidence = Object.hasOwn(project, 'ciPermissions');
  for (const rawRow of rawRows) {
    /** @type {Record<string, unknown>} */
    const row = Object(rawRow);
    /** @type {Record<string, unknown>} */
    const src = Object(row.github);
    if (hasParent ? (row['Parent key'] !== '' && !githubIsId(row['Parent key'])) : Object.hasOwn(row, 'Parent key')) {
      return refuse('it stores an unreadable parent key.');
    }
    if (!githubIsId(src.issueId) || !githubIsId(src.itemId) || !githubIsId(src.repositoryId)
      || typeof src.isArchived !== 'boolean'
      || (src.state !== null && !GITHUB_ISSUE_STATES.includes(src.state))
      || (src.stateReason !== null && !GITHUB_STATE_REASONS.includes(src.stateReason))
      || (src.closingPrMergedAt !== null && !githubIsInstant(src.closingPrMergedAt))
      || typeof src.closingPrsUnreadable !== 'boolean' || typeof src.closingPrsCapped !== 'boolean'
      || typeof src.renamedTail !== 'boolean' || typeof src.unrecordedStatus !== 'boolean') {
      return refuse('its stored GitHub issue details are not the ones GitHub returns.');
    }
    for (const column of GITHUB_STORED_DATE_COLUMNS) {
      if (row[column] !== '' && !githubIsInstant(row[column])) return refuse(`it stores a ${column} date GitHub could not have returned.`);
    }
    if (GITHUB_TRANSITION_COLUMNS.some(column => typeof row[column] !== 'string')
      || (row['Status Transition.date'] !== '' && !githubIsInstant(row['Status Transition.date']))) {
      return refuse('it stores a Status move GitHub could not have returned.');
    }
    if (Object.hasOwn(src, 'addedClosed') && (src.addedClosed !== true || src.state !== 'CLOSED'
      || row['Resolved'] === '' || row['Status'] !== '' || src.unrecordedStatus
      || ['Status Transition.from', 'Status Transition.to', 'Status Transition.date'].some(column => row[column] !== ''))) {
      return refuse('it stores an added-closed marker that disagrees with its issue or Status history.');
    }
    const labelEvents = src.labelEvents;
    const hasEvents = Object.hasOwn(src, 'labelEvents');
    const hasReadAt = Object.hasOwn(src, 'blockedReadAt');
    if (hasEvents !== hasReadAt || (hasEvents && (!githubBlockedInstantValid(src.blockedReadAt)
      || !githubLabelEventsValid(labelEvents)
      || labelEvents.some((e, i) => i > 0 && Date.parse(e.createdAt) < Date.parse(labelEvents[i - 1].createdAt))))) {
      return refuse('it stores label history GitHub could not have returned.');
    }
    if (Object.keys(row).some(k => /^Labels(?:_\d+)?$/.test(k) && typeof row[k] !== 'string')) {
      return refuse('it stores labels GitHub could not have returned.');
    }
    if (typeof row['Issue Type'] !== 'string') return refuse('it stores an Issue Type GitHub could not have returned.');
    // A row saved before the count was read has none; read as zero, a parent would count as a delivery.
    if (!githubIsCount(src.subIssueCount)) return refuse('it stores a sub-issue count GitHub could not have returned.');
    // Older snapshots have no review inventory. A present inventory is untrusted and must agree
    // with the old earliest-merge field before any row replaces the current dataset.
    if (src.closingPrReviews !== undefined && src.closingPrReviews !== null) {
      if (src.closingPrsUnreadable || !githubReviewRecordsValid(src.closingPrReviews, reviewIdentities, evidence, evidence)
        || !githubReviewMergeMatches(src.closingPrReviews, src.closingPrMergedAt)) {
        return refuse('it stores pull request review evidence GitHub could not have returned.');
      }
    }
    const key = String(row['Issue key'] || '').trim();
    if (!key) return refuse('it stores a row with no issue key.');
    if (!cards.has(key)) cards.set(key, []);
    /** @type {Record<string, unknown>[]} */ (cards.get(key)).push(row);
  }
  // Each card is its rows: they must agree on everything but the move, a card with no move is
  // one blank row, and the identities the live read enforces stay unique across cards, since a
  // repeat is individually valid in every field and would count one issue twice.
  const itemIds = new Set();
  const issueIds = new Set();
  for (const rows of cards.values()) {
    const card = githubStoredCardCells(rows[0]);
    if (rows.some(row => githubStoredCardCells(row) !== card)) return refuse('it stores rows of one issue that disagree about that issue.');
    const blank = rows.filter(row => row['Status Transition.date'] === '');
    if (blank.length && (rows.length > 1 || blank[0]['Status Transition.from'] !== '' || blank[0]['Status Transition.to'] !== '')) {
      return refuse('it stores an issue both with and without Status moves.');
    }
    /** @type {Record<string, unknown>} */
    const firstSource = Object(rows[0].github);
    if (firstSource.unrecordedStatus && rows.some(row => row['Status Transition.date'] !== '')) {
      return refuse('it stores Status moves for an issue GitHub has no record of.');
    }
    /** @type {Record<string, unknown>} */
    const src = Object(rows[0].github);
    if (itemIds.has(src.itemId) || issueIds.has(src.issueId)) return refuse('it stores two issues with the same Project item or issue.');
    itemIds.add(src.itemId);
    issueIds.add(src.issueId);
  }
  // The repositories the cards live in, named by each card's own key, the one holding the most cards first.
  /** @type {{id: string, nameWithOwner: string, cards: number}[]} */
  const cardRepositories = [];
  for (const [key, rows] of cards) {
    const id = /** @type {string} */ (Object(rows[0].github).repositoryId);
    const nameWithOwner = key.slice(0, key.lastIndexOf('#'));
    const known = cardRepositories.find(repository => repository.id === id || repository.nameWithOwner === nameWithOwner);
    if (!known) cardRepositories.push({ id, nameWithOwner, cards: 1 });
    else if (known.id !== id || known.nameWithOwner !== nameWithOwner) return refuse('it stores one repository under two names or two identifiers.');
    else known.cards++;
  }
  if (!Object.hasOwn(Object(live.githubProject), 'repositories')) {
    project.repositories = cardRepositories.sort((a, b) => b.cards - a.cards || (a.nameWithOwner < b.nameWithOwner ? -1 : 1))
      .map(({ id, nameWithOwner }) => ({ id, nameWithOwner }));
  } else if (cardRepositories.some(lived => !project.repositories.some(member => member.id === lived.id && member.nameWithOwner === lived.nameWithOwner))) {
    return refuse('its stored repositories are not the ones its issues live in.');
  }
  /** @param {string} flag */
  const flagged = flag => [...cards.values()].filter(rows => {
    /** @type {Record<string, unknown>} */
    const source = Object(rows[0].github);
    return source[flag];
  }).length;
  if (project.history.statusUnrecorded !== flagged('unrecordedStatus')) {
    return refuse('its count of issues GitHub has no record of does not match its issues.');
  }
  if (project.history.renamedTail !== flagged('renamedTail')) {
    return refuse('its count of issues whose last Status move names a retired Status does not match its issues.');
  }
  if (project.history.unreadableClosingPrs !== flagged('closingPrsUnreadable')) {
    return refuse('its count of issues whose closing pull requests could not be read does not match its issues.');
  }
  if (project.history.closingPrsCapped !== flagged('closingPrsCapped')) {
    return refuse('its count of issues with more than ten closing pull requests does not match its issues.');
  }
  const addedClosed = [...cards.values()].filter(rows => {
    /** @type {Record<string, unknown>} */
    const source = Object(rows[0].github);
    return rows[0]['Status Transition.date'] === '' && (source.addedClosed === true || githubIsId(rows[0]['Status'])) && !source.unrecordedStatus;
  });
  if (addedClosed.some(rows => {
    /** @type {Record<string, unknown>} */
    const source = Object(rows[0].github);
    return source.state !== 'CLOSED';
  })) {
    return refuse('it stores an issue that is not closed with a Status but no Status move.');
  }
  if (project.history.addedClosed !== addedClosed.length) {
    return refuse('its count of issues added after they were closed does not match its issues.');
  }
  if (evidence && project.history.unreadableRevertRefs !== githubUnreadableRevertRefs(rawRows)) {
    return refuse('its count of merged pull requests whose reverts could not be read does not match its pull requests.');
  }
  if (evidence && project.history.revertRefsCapped !== githubCappedRevertRefs(rawRows)) {
    return refuse('its count of merged pull requests with more than fifty references does not match its pull requests.');
  }
  if (githubBudgetVerdictLacksReset(rawRows, project.ciBudgetReset)) {
    return refuse('its stored CI budget reset disagrees with its pull request verdicts.');
  }
  if (project.continuation) {
    const rebuilt = githubRebuildStoredContinuation(project, cards);
    if (!rebuilt || rebuilt.outcome !== 'ok' || !rebuilt.githubProject) return refuse('its retained continuation evidence no longer reconstructs this Project.');
    const expected = new Map();
    for (const row of rebuilt.rawRows) {
      const id = Object(row.github).issueId;
      if (!expected.has(id)) expected.set(id, []);
      expected.get(id).push(row);
    }
    for (const rows of cards.values()) {
      const matches = expected.get(Object(rows[0].github).issueId);
      if (!matches || matches.length !== rows.length || rows.some((row, i) => {
        const other = matches[i];
        const source = Object(row.github);
        const expectedSource = Object(other.github);
        return ['Issue key', 'Created', 'Resolved', 'Resolution', 'Status', ...GITHUB_TRANSITION_COLUMNS].some(key => row[key] !== other[key])
          || ['issueId', 'itemId', 'repositoryId', 'state', 'stateReason', 'isArchived', 'renamedTail', 'unrecordedStatus', 'addedClosed', 'continuationSourceId'].some(key => source[key] !== expectedSource[key]);
      })) return refuse('its saved issue history disagrees with its retained continuation evidence.');
    }
    const rebuiltProject = rebuilt.githubProject;
    if (GITHUB_HISTORY_COUNTS.some(key => project.history[key] !== rebuiltProject.history[key])
      || JSON.stringify(project.missingFields) !== JSON.stringify(rebuiltProject.missingFields)) {
      return refuse('its saved history or missing-data counts disagree with its retained continuation evidence.');
    }
  } else if (rawRows.some(row => Object(Object(row).github).continuationSourceId !== undefined)) {
    return refuse('its rows carry continuation markers but the original history record is missing.');
  }
  return { project, refusal: '' };
}

// Everything a stored row says about its card — every cell but the move, and the source
// metadata — as one comparable string, keys sorted so property order cannot tell rows apart.
/** @param {Record<string, unknown>} row */
function githubStoredCardCells(row) {
  /** @param {unknown} obj @returns {[string, unknown][]} */
  const sorted = obj => {
    /** @type {Record<string, unknown>} */
    const fields = Object(obj);
    return Object.keys(fields).sort().map(k => [k, fields[k]]);
  };
  return JSON.stringify(sorted(row).filter(([k]) => !GITHUB_TRANSITION_COLUMNS.includes(k))
    .map(([k, v]) => [k, k === 'github' ? sorted(v) : v]));
}
