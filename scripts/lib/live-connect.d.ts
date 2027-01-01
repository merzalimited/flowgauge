// The shapes a live source hands the shared board load (src/script/01b-live-board-load.js), and the answers and
// Channel messages of the native commands. An answer mirrors its Rust `Ok` type with only the fields the page reads,
// an `Option` as `| null` and a unit as `null`; a raw Jira passthrough lists its fields as optional, and an answer the
// page hands whole to a validator is `unknown`. A rejection or thrown value stays `unknown`, read as a `LiveFailure`.
interface LiveChannel<T> { onmessage: ((message: T) => void)|null; }
type LiveFailure = Readonly<Record<string, unknown>>;
type LiveWordingEntries = [string, string|((failure: LiveFailure) => string)][];
// Looked up by whatever `kind` a failure carries: only a string kind in the Map speaks.
type LiveWording = {kinds: ReadonlyMap<unknown, unknown>; floor: string};
interface LiveSurface {
  status: string; statusMirror?: string; useToken?: string;
  wrap: string; bar: string; fill: string; count: string; cancel: string;
  refocus: string[]; dock: boolean;
}
type SavedBoardReloadMode = 'open'|'keep';
type SavedBoardReloadTerminal = { kind: 'fresh' } | { kind: 'unreachable', copy: 'shown'|'kept' }
  | { kind: 'refused'|'cancelled'|'declined', sentence: string } | { kind: 'superseded' } | { kind: 'busy' };
type SavedBoardReloadOutcome = SavedBoardReloadTerminal | { kind: 'pending', completion: Promise<SavedBoardReloadTerminal> };
type LiveBoardCommit = { kind: 'fresh', completion: Promise<SavedBoardReloadTerminal>|void } | { kind: 'refused', sentence: string };
interface LiveProgressView { pct: number|null; text: string; notice?: string; }
// Every source's map returns a non-empty refusal or a dataset.
interface LiveRefusedLoad {
  refusal: string; refused?: () => void;
  dataset?: undefined; name?: undefined; statsPrefix?: undefined; statsSuffix?: undefined; unreadable?: undefined;
  unusable?: undefined; committed?: undefined;
}
interface LiveLoadedLoad {
  refusal?: undefined; refused?: undefined;
  dataset: Omit<DatasetCommit, 'fresh'>; name?: string; statsPrefix?: string; statsSuffix?: string; unreadable: string;
  unusable: string; committed?: (trackReload: boolean) => Promise<SavedBoardReloadTerminal>|void;
}
type LiveMappedLoad = LiveRefusedLoad|LiveLoadedLoad;
// Method syntax keeps a source with typed members assignable where the shared load holds a bare LiveSource.
interface LiveSource<Request = unknown, Answer = unknown, Tick = unknown, Local = unknown, Stored = unknown> {
  signInGeneration?: () => number;
  progress(tick: Tick|null): LiveProgressView;
  cancelRead(): unknown;
  copy: {reading(request: Request): string; cancelled: string; discarded: string};
  ejectCopy: {title: string; label: string};
  ejectAbandonsLoad?: boolean;
  read(request: Request, onTick: (tick: Tick|null) => void, isCurrent: () => boolean): Promise<Answer>;
  localRead?(request: Request, answer: Answer): Local|Promise<Local>;
  map(answer: Answer, request: Request, inPlace: boolean, local: Local): LiveMappedLoad;
  savedPull?: LiveSavedPullSource<Request, Answer>;
  restoreKey: LiveRestoreKey;
  restoreRecord(request: Request): Stored|null;
  restoreRequest(record: Partial<Stored>|null, isCurrent: () => boolean): Request|null|Promise<Request|null>;
  backToChooser(): void;
}
// The source whose last load a restore record remembers on this device.
type LiveRestoreKey = 'jira'|'github-project'|'github-repository';
// How a source keeps a copy of each board it loads: its source key, the identity of the board a request reads,
// whether an answer met a connection failure, and the signed-in account's key, null while none can be named.
interface LiveSavedPullSource<Request = unknown, Answer = unknown> {
  key: LiveSavedPullKey;
  identity(request: Request): string;
  restoredIdentity(record: any): string|null;
  answerUnreachable(answer: Answer): boolean;
  currentAccountKey(): string|null;
}
interface LiveChip {
  btn: string; name: string; initialName: string; menu: string; menuClass: string; menuLabel: string;
  after: string|null; anchor(panel: HTMLElement, btn: HTMLElement): void; escRefocus: boolean;
}
interface LiveChipView { name: string; tip: string; label: string; }

// Jira answers (src-tauri/src/jira). Boards and projects are raw Jira REST objects.
interface JiraBoard {
  id?: number|null; name?: string|null; type?: string|null;
  location?: {projectKey?: string|null; projectName?: string|null}|null;
}
interface JiraProject { id?: string|null; key?: string|null; name?: string|null; }
interface JiraListing<T> { values: T[]; partial: boolean; }
// Rust builds each issue with its listing key, a non-empty string (jira/listing.rs build_issue_row).
interface JiraPullResult {
  issues: (JiraLiveIssue & {key: string})[]; partial: boolean; errors: string[];
  errorKinds: {kind: string; count: number}[];
}
interface JiraFetchProgress { phase: 'listing'|'changelog'|'changelog-reresolve'; done: number; total: number; }
type JiraCredentialIssue = 'corrupt'|'unavailable'|'readback'|'too-large'|'filesystem'|'incomplete-forget'
  |'restore-block-failed'|'unconfirmed'|'interrupted'|'network'|'auth-failed'|'forbidden'|'not-issued';
// `restorePending` is optional only for the page's own stand-ins, and every read treats its absence as false.
interface JiraCredentialStatus {
  remembered: boolean; issue: JiraCredentialIssue|null; savePending: boolean; cleanupPending: boolean;
  restorePending?: boolean;
}
interface JiraSessionStatus {
  connected: boolean; site?: string|null; method?: string|null; account?: {id: string; name: string}|null;
  credentials: JiraCredentialStatus;
}
interface JiraConnectInfo { displayName: string; credentials: JiraCredentialStatus; }
type JiraOAuthBegin = {kind: 'connected'; displayName: string}|{kind: 'chooseSite'; sites: {name: string; host: string}[]};
// state.liveCredentialStatus: the last accepted session status, as liveApplyCredentialStatus records it.
interface LiveCredentialState {
  connected: boolean; site: string|null; method: string|null; account: {id: string; name: string}|null;
  credentials: JiraCredentialStatus; confirmedDisconnect: boolean;
}
// The source of a saved board copy, the text before the first "|" of its id.
type LiveSavedPullKey = 'jira'|'github-project'|'github-repository';
// The sources whose newest copy is offered from the start screen; repository copies are not.
type LiveOfferKey = 'jira'|'github-project';
// A copy offered from the start screen, as state.liveOfflineCopies holds it.
interface LiveOfflineCopy { id: string; name: string; pulledAt: string; account: string; accountKey: string; githubUserId?: string; }
// The saved copy on screen: state.liveSavedPullShown, valid while rawRows is the showing dataset's.
interface LiveSavedPullShown { id: string; key: LiveSavedPullKey; record: LiveSavedPullRecord; rawRows: unknown[]; }
// What a source's saved copy does after a restart: shown, offered from the start screen, or neither.
type LiveSavedPullMode = 'connected'|'show'|'signed-out'|'offer'|null;
interface LiveBoardStartup {
  preferred: string|null;
  listing: ReturnType<typeof refreshBoardCopies>;
  cancelled: boolean;
  excluded: Set<LiveSavedPullKey>;
  unreachable: Map<LiveSavedPullKey, {id: string; accountKey: string|null; request: unknown}>;
  current(): boolean;
  acquired(owner: number): void;
}
// One source's startup for liveShowSavedPullAtStart: its start mode once its first terminal sign-in status settles.
interface LiveSavedPullStart {
  source: LiveSource & {savedPull: LiveSavedPullSource & {key: LiveSavedPullKey}}; surface: LiveSurface; start: Promise<LiveSavedPullMode>;
}
// One Jira pull's parameters, also kept as liveConnect.lastPull. A picked board may lack an id or a name.
interface JiraLiveRequest {
  project: string; boardId?: number|null; boardShape: LiveBoardShape|null; boardLabel?: string|null;
}
// The cause tags JIRA_SOURCE.localRead reads for a pull's dataset.
interface JiraLocalRead { causeTagsKey: string; causeTags: Awaited<ReturnType<typeof loadCauseTags>>; }
// The restore record JIRA_SOURCE.restoreRecord writes.
interface JiraRestoreRecord {
  site: string; flagField: string; lastPull: JiraLiveRequest; boards: JiraBoard[]; projects: JiraProject[];
}

// GitHub answers (src-tauri/src/github). A read's whole answer goes to its validator; these list what the page
// reads around it.
// The restore record GITHUB_SOURCE.restoreRecord writes: the address of the Project on screen.
interface GithubRestoreRecord { source: 'github-project'; projectRef: string; }
type GithubSavedSignIn = 'remembered'|'not-saved'|'unconfirmed'|'none'|'forgotten'|'forget-pending'|'forget-failed'
  |'ended'|'unreadable'|'unchecked'|'unavailable';
interface GithubDeviceBegin { userCode: string; verificationUri: string; expiresIn: number; browserOpened: boolean; }
type GithubUnremovedFile = 'ci_cache'|'usage_list'|'database_busy'|'database_unreadable';
interface GithubDisconnected { saved: GithubSavedSignIn; unremoved: GithubUnremovedFile[]|null; }
// Stand-in responses may omit userId. The native commands always return a string or null. savedDataKept is sent only when true.
interface GithubConnected { login: string; userId?: string|null; saved: GithubSavedSignIn; savedDataKept?: boolean; }
interface GithubSessionStatus { connected: boolean; login: string|null; userId?: string|null; saved: GithubSavedSignIn; savedDataKept?: boolean; }
interface GithubProjectProgress { phase: string; loaded: number; total: number; }
interface GithubCiUpdate { id: string; ci: GithubCiVerdict|null; }
interface GithubProjectRead { projectId: string; }
interface GithubRepositoryRead { repository: {installationId: number; id: string}; reads?: undefined; }
interface GithubRepositoriesRead { reads: GithubRepositoryRead[]; repository?: undefined; }
interface GithubProjectCiRead { projectId: string; ciBudgetReset: string|null; updates: GithubCiUpdate[]; }
interface GithubCiRetry { projectId: string; ciPermissions: unknown; ciBudgetReset: string|null; updates: GithubCiUpdate[]; }
interface GithubRange { low: number; high: number; }
interface GithubAllowance extends GithubRange { remaining: number; reset: number; }
// The size check's answer once githubRepositoryEstimateFrom has checked every field.
interface GithubRepositoryEstimate {
  issues: number; mergedPullRequests: number; repositories: number; probeRequests: number; stageOneRequests: number;
  fits: boolean; big: boolean; firstSeconds: GithubRange; seconds: GithubRange; core: GithubAllowance; graphql: GithubAllowance;
}
// A picked repository as the native reads name it; a load reads one, or several together.
interface GithubRepositoryRef { installationId: number; repositoryId: string; }
type GithubRepositoryRequest = (GithubRepositoryRef & {repositories?: undefined})|{repositories: readonly GithubRepositoryRef[]};
// The restore record GITHUB_REPOSITORY_SOURCE.restoreRecord writes: the repositories on screen, in request order.
interface GithubRepositoryRestoreRecord { repositories: (GithubRepositoryRef & {nameWithOwner: string})[]; }
interface GithubSizeCheck { cancel(value?: undefined): void; }
type GithubSizeChecked = {estimate: GithubRepositoryEstimate; reason?: undefined}|{reason: string; estimate?: undefined};

interface DesktopAnswers {
  'plugin:window|close': null;
  'plugin:window|is_maximized': boolean;
  'plugin:window|minimize': null;
  'plugin:window|toggle_maximize': null;
  github_cancel: null;
  github_check: GithubConnected;
  github_ci_retry: GithubCiRetry;
  github_device_begin: GithubDeviceBegin;
  github_device_wait: GithubConnected;
  github_disconnect: GithubDisconnected;
  github_engineering_flow_fetch: unknown;
  github_load_report: null;
  github_project_cancel: null;
  github_project_ci_fetch: GithubProjectCiRead;
  github_project_engineering_fetch: unknown;
  github_project_fetch: GithubProjectRead;
  github_project_merged_fetch: unknown;
  github_repositories: UsageRepositoryChoice[];
  github_repositories_fetch: GithubRepositoriesRead;
  github_repository_ci_fetch: unknown;
  github_repository_estimate: unknown;
  github_repository_fetch: GithubRepositoryRead;
  github_repository_merged_fetch: unknown;
  github_session_retry: GithubSessionStatus | null;
  github_session_status: GithubSessionStatus;
  github_usage_pull_requests: unknown;
  github_usage_saved_pull_requests: unknown;
  jira_board_config: JiraBoardConfig;
  jira_boards: JiraListing<JiraBoard>;
  jira_cancel: null;
  jira_connect: JiraConnectInfo;
  jira_diagnostics: string;
  jira_disconnect: JiraSessionStatus;
  jira_fetch: JiraPullResult;
  jira_fields: unknown;
  jira_oauth_begin: JiraOAuthBegin;
  jira_oauth_cancel: null;
  jira_oauth_select_site: JiraConnectInfo;
  jira_projects: JiraListing<JiraProject>;
  jira_session_retry: JiraSessionStatus | null;
  jira_session_status: JiraSessionStatus;
  open_third_party_notices: null;
  title_bar_double_click: null;
}
