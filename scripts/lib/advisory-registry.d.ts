// The advisory registry and its resolvers, checked in src/script/16z-advisory-registry.js,
// src/script/17-notifications-tray.js, src/script/14a-page-banner.js and
// src/script/14-missing-data-banner.js, plus the unchanged
// browser dependencies they call. Dependency bodies remain unchecked.
type AdvisoryId =
  |'board-disclosure'|'header-recognition'|'csv-parse-errors'|'charset'|'date-parse'
  |'unreadable-time-in-status'|'negative-time-in-status'|'contradictory-time-in-status'|'completed-before-created'|'timezone-shift'
  |'partial-transition'|'missing-data'|'github-read-disclosure'|'github-missing-fields'|'multi-project'
  |'scrum-board'|'subtask-rollup'|'container-exclusion'|'workflow-config'|'off-board-statuses'
  |'cfd-dysfunction'|'bulk-migration'|'export-recency'|'left-censored'|'live-partial';
type AdvisoryTier = 1|2;
// A measure an active advisory can qualify; a limitation chip marks each figure built from one.
type LimitedMeasure = 'throughput'|'lead-time'|'cycle-time'|'flow-efficiency'|'wait-time'|'wip'|'work-item-age'|'forecast';
type BannerId = `${string}Banner`;
type BannerStateKey = `${string}Expanded`;
// What an entry's banner(v) states. The three DOM ids are the registry's to derive, never content.
interface PageBannerContent {
  iconSvg: SafeHtml;
  headline: string;
  variantClass?: string;
  bodyLines?: SafeHtml[];
  detailHtml?: SafeHtml|null;
  expandLabel?: string;
  primaryActions?: SafeHtml;
  notifId?: never;
  bannerId?: never;
  stateKey?: never;
}
type PageBannerOptions = Omit<PageBannerContent, 'notifId'|'bannerId'|'stateKey'> &
  {notifId: AdvisoryId; bannerId: BannerId; stateKey: BannerStateKey};
interface AdvisoryDefinition<Id extends AdvisoryId, V> {
  id: Id;
  tier: AdvisoryTier;
  slotId: string;
  detect: () => V|null;
  memoInputs?: () => unknown[];
  label: (v: V) => string;
  banner: (v: V) => PageBannerContent;
  afterRender?: (slot: HTMLElement, v: V) => void;
  affects?: (v: V) => readonly LimitedMeasure[];
  bannerId?: BannerId;
  stateKey?: BannerStateKey;
  startsInline?: never;
}
interface RegisteredAdvisory<Id extends AdvisoryId, V> {
  id: Id;
  tier: AdvisoryTier;
  slotId: string;
  notifId: Id;
  bannerId: BannerId;
  stateKey: BannerStateKey;
  detect: () => V|null;
  _rawDetect: () => V|null;
  memoInputs?: () => unknown[];
  tray: () => {label: string}|null;
  render: () => void;
  limits: () => readonly LimitedMeasure[];
  startsInline?: undefined;
}
interface BoardDisclosureAdvisory {
  id: 'board-disclosure';
  tier: AdvisoryTier;
  startsInline: true;
  slotId: string;
  render: () => void;
  tray: () => {label: string}|null;
  detect?: undefined;
  limits?: undefined;
}
interface ActiveAdvisory {id: AdvisoryId; label: string}
interface AdvisoryChoices {expanded: Set<AdvisoryId>; dismissed: Set<AdvisoryId>}

type LivePartialKinds = Array<{kind: string; count: number}>|null;
// A PapaParse row error as state.csvParseErrors keeps it.
interface CsvParseError {code: string; row?: number}
type CfdStallSignal = Extract<CfdDysfunctionSignal, {kind: 'delivery-stall'}>;
interface SuspiciousStatusCategory {
  id: string; name: string; category: 'done'|'todo'; kind: 'done-but-inflight'|'todo-but-committed';
}
interface OffBoardStatus {id: string; name: string; count: number}
interface MissingDataAdvisory {
  findings: {missing: string; affected: string; fix: SafeHtml}[];
  fallbacks: {message: SafeHtml; affects: readonly LimitedMeasure[]}[];
}
interface GithubTypePlacement {
  untyped: number; placedByLabel: number; unrecognised: number; conflicting: number;
  labels: {label: string; key: string; count: number; type: string}[];
  typeNames: string[];
}
interface GithubShownMissingField {field: string; count: number; reason?: string}
type GithubNotDelivered = {cause: string; count: number}[];
// A row of a repository read: GitHub metadata, closing pull request records possibly unread.
type GithubRepositoryReadRow = NormalizedIssue & {github: GithubQualityMetadata & Record<string, unknown>};
interface GithubRepositoryReadDisclosureMember {
  nameWithOwner: string;
  mergedPullRequests: GithubSingleRepositorySource['mergedPullRequests'];
  qualityLimit: GithubRepositoryQualityLimit|undefined;
  permissionsStopped: boolean;
  ciPermissionReason: 'checks-permission'|'statuses-permission'|'unreadable-checks-permission'|'actions-permission'|null;
  unreadableClosingPrs: number; closingPrsCapped: number; unreadableRevertRefs: number; revertRefsCapped: number;
  ciUnreadable: number; ciCapped: number; ciIncomplete: number; ciUnplaceable: number; ciBudgetExhausted: number; ciNotRead: number;
  ciBudgetReset: string|null;
}
interface GithubRepositoryReadDisclosure {
  repository: true; combined: boolean; cards: number; placement: GithubTypePlacement;
  members: GithubRepositoryReadDisclosureMember[];
  unaccountedClosed: number; notDelivered: GithubNotDelivered;
}
// The Project's stored history counts the banner reads; advisory-registry.contract.ts ties each name to GITHUB_LEGACY_HISTORY_COUNTS.
type GithubProjectHistoryCount =
  |'withHistory'|'closingPrsCapped'|'unreadableClosingPrs'|'addTimeStatusOnly'|'neverPlaced'|'statusUnrecorded'
  |'rejoined'|'statusCleared'|'renamedTail'|'rejoinedWithoutRemoval'|'foreignProjectEvents'|'automatedMoves';
type GithubProjectReadDisclosure = Record<GithubProjectHistoryCount, number> & {
  repository?: undefined; cards: number;
  continuation?: {
    sourceTitle: string; sourceOwner: string; sourceNumber: number;
    targetTitle: string; targetOwner: string; targetNumber: number;
    boundaryAt: string; originalMoves: number; laterMoves: number;
  };
  closedWithoutDoneMove: number; openInDone: number; closeDisagreement: number; prMergeDisagreement: number;
  addedClosedDelivered: number; addedClosedDiscarded: number; addedClosedUnaccounted: number;
  placement: GithubTypePlacement; shownFields: GithubShownMissingField[]; notDelivered: GithubNotDelivered;
};
