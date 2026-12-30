// ============================================================================
// STATE
// ============================================================================
// Tweakable thresholds: the defaults for the thresholds the
// Tweaks panel exposes. Everything else lives in `state` below.
const TWEAK_DEFAULTS = {
  "abandonedConcentrationThreshold": 50,
  "dcGreenRatio": 0.95,
  "dcAmberRatio": 0.80,
  "dcWindow": 4,
  "trendWindowDays": 14,
  "throughputMaDays": 14,
  "mcDisablePeriods": 14,
  "mcWarnPeriods": 28,
  "blockerAgeBuckets": [3, 7, 14]
};

// Light dashboard personalization: the canonical KPI layout. The single
// source for BOTH state.layout's default (below) and the reset/reorder helpers in
// 13c-headline-tiles.js / 25-init.js — never re-declare it. Deep-clone into
// state.layout so a runtime mutation (reorder/hide) can't corrupt this template.
const DEFAULT_LAYOUT = {
  version: 1,
  clusterOrder: ['predictability', 'volume', 'speed', 'waste'],
  tileOrder: {
    predictability: ['sle', 'lead-dist', 'lead', 'wait', 'cycle-dist', 'cycle'],
    volume: ['delivered', 'wip', 'netflow'],
    speed: ['throughput', 'flow-eff'],
    waste: ['abandoned', 'discarded', 'blocked', 'reopened'],
  },
  // Fold budget: the two distribution strips start hidden so the tab strip is
  // visible on first paint at 1440x900. They are not removed — Customise lists them
  // in the hidden-tiles tray, one click restores them, and the full Lead Time and
  // Cycle Time charts below carry the same percentiles either way. A user who has
  // already saved a layout keeps it; this default reaches fresh loads only.
  hidden: ['lead-dist', 'cycle-dist'],
};

// The single allowlist both persisted activeTab read paths (localStorage in
// 11-rendering.js, snapshot restore in 03b-settings-restoration.js) gate against.
// Usage is a tab on the desktop only.
const TAB_IDS = new Set(['now', 'risk', 'forecast', 'coach', ...(IS_DESKTOP ? ['usage'] : [])]);

/**
 * @typedef {{from: Date|null, to: Date|null}} ForecastDateWindow
 * @typedef {{from: Date, to: Date, preset?: number|null}} MCSamplingWindow
 * @typedef {{date: Date, count: number}} ThroughputBucket
 * @typedef {ThroughputBucket[] & {dropped?: number}} ThroughputBuckets
 * @typedef {{source: 'project'|'repository', errors: {kinds: Map<string, unknown>, floor: string},
 *   stage: 'merged'|'engineering'|'ci', phase: 'reading'|'stopped'|'signed-out'|'failed', ids: Set<string>,
 *   cancelRequested: boolean, flow: number, revision: number, paintTimer: number|null,
 *   tick: {phase?: string, loaded?: number, total?: number}|null, projectRef?: string, boardCopyId: string,
 *   startup?: GithubProjectStartup, projectAccount?: GithubProjectReadAccount, complete: ((outcome: SavedBoardReloadTerminal) => void)|null}} GithubStagedReadRun
 * @typedef {{id: string, step: number, timer: number|null, running: boolean, ended: boolean,
 *   completion: Promise<SavedBoardReloadTerminal>|null, startupProject?: StartupProjectSync}} BoardSync
 * @typedef {{record: LiveSavedPullRecord, signIn: number, rawRows: RawIssueRow[],
 *   signedOut?: boolean, action?: 'connect'|'reopen'}} StartupProjectSync
 * @typedef {{sync?: BoardSync, unreadableCopy?: boolean}} GithubProjectStartup
 * @typedef {{flow: number, userId: string|null, accountKey: string|null}} GithubProjectReadAccount
 * @typedef {{projectRef: string, startup?: GithubProjectStartup, account?: GithubProjectReadAccount}} GithubProjectRequest
 * @typedef {{extendToCoverage?: boolean, cutoffMs?: number, floorMs?: number}} ThroughputBucketOptions
 * @typedef {number[] & {dropped?: number}} MCPoolCounts
 * @typedef {Record<string, unknown> & {
 *   rows: NormalizedIssue[], keylessRows: NormalizedIssue[], filtered: NormalizedIssue[], filteredNoDate: NormalizedIssue[],
 *   filterableCols: FilterColumn[], _filteredRowsComputes?: number,
 *   chartDateRanges: Record<string, ForecastDateWindow & {preset?: string|null}>,
 *   filters: Record<string, Set<unknown>>, completionRule: unknown, abandonedRule: unknown,
 *   sleConfidence: 70|85|95|98, distVisible: Record<string, boolean>,
 *   dcWindow: unknown, dcGreenRatio: unknown, dcAmberRatio: unknown, abandonedConcentrationThreshold: unknown,
 *   _getCompletedGlobalCalls?: number, _getCompletedComputes?: number, _getCycleSeriesComputes?: number,
 *   _throughputExtendBuilds?: number,
 *   qualityMode: 'weekly'|'backlog', throughputPeriod: unknown, throughputMovingAverage: boolean, throughputMaDays: number, childSplitExclusion: unknown, excludeContainers: unknown,
 *   systemLTExcludeUnworked: unknown, slashDateOverride: 'mdy'|'dmy'|null, activeTab: unknown,
 *   inferredCategoryBaseline?: Readonly<Record<string, unknown>>, statusCategoriesKeyedByName?: boolean,
 *   statusCategoriesById: Record<string, unknown>, statusIdNames: Record<string, unknown>,
 *   workflowDefinition: LiveWorkflow, stageIndexOf: (key: WorkflowKey) => number|null,
 *   statusOverridesStorageKey: string, workflowDefStorageKey: string, workflowConfirmedStorageKey: string,
 *   pendingStatusOverrides: unknown, pendingWorkflowDefinition: unknown, pendingGithubLabelTypes: unknown,
 *   githubLabelTypes: {projectId: string, map: Map<string, string>}|null,
 *   rawRows: RawIssueRow[], columns: string[], currentCsvText: string|null, currentCsvName: string|null,
 *   githubProject: GithubProjectSource|null, githubRepository: GithubRepositorySource|null,
 *   githubLoad: {generation: number, busy: boolean, ciRetryBusy: boolean, ciRetry: {at: number, timer: number}|null,
 *     stagedRead: GithubStagedReadRun|null,
 *     continuationGeneration: number, continuationDraft: GithubContinuation|null, continuationSaving: boolean},
 *   liveBoardConfig: unknown, liveActive: boolean, csvParseErrors: unknown[],
 *   liveCredentialStatus: LiveCredentialState|null, liveCredentialGeneration: number, liveLoadGuardToken: number,
 *   liveOfflineCopies: Record<LiveOfferKey, LiveOfflineCopy|null>, liveSavedPullShown: LiveSavedPullShown|null,
 *   boardCopiesWithdrawn: Set<string>, boardCopies: BoardCopiesListing|null, boardShown: {id: string, rawRows: unknown[]}|null,
 *   boardSync: BoardSync|null, githubSavedSignIn: GithubSavedSignIn|null,
 *   liveLoading: boolean, liveCancelRequested: boolean,
 *   livePartial: {failed: number, kinds: LivePartialKinds}|null, livePartialBannerExpanded: boolean,
 *   githubRepositoryPicker: {generation: number, repositories: UsageRepositoryChoice[], selected: GithubRepositoryRef[]},
 *   causeTags: Record<string, string[]>, causeTagsKey: string|null, causeTagsReadIssue: null|'unreadable'|{dropped: number},
 *   snapshotRestoreInProgress: boolean, currentSnapshotId?: string|null,
 *   loadGeneration: number, uploadEventPending: boolean,
 *   githubLogin: string|null, githubUserId: string|null, githubSignInGeneration: number, githubOfflineFlow: number|null,
 *   inputFormat: 'snapshot'|'transitions', slashDateOrder: 'mdy'|'dmy',
 *   detectedStatusIds: DetectedStatus[],
 *   dateRange: ForecastDateWindow, breakdownBy: string, mcForecastGroup: string,
 *   mcSamplingWindow: MCSamplingWindow|null, mcThroughputScale: number, mcSplitRate: MCRange,
 *   mcSprintWeeks: number, mcDisablePeriods: number, mcWarnPeriods: number,
 *   mcWarnRowCount?: number, mcDisableRowCount?: number,
 *   parentForecastMemo: Map<string, EpicForecastMemo>,
 *   epicConfidence: EpicConfidence,
 *   epicFilter: EpicFilter,
 *   epicInspector: EpicInspectorState|null,
 *   cohortMemo: CohortMemo|null,
 *   usage: UsageState & {repoSeeded: boolean},
 *   charts: Record<string, MountedChart|undefined> & {aging?: AgingChart},
 *   chartRuntime: Record<string, ChartRuntime|undefined>, scatterSplitView: string, theme: string,
 *   omarchyLook: {available: boolean, follow: boolean, palette: OmarchyPalette|null, missedRead: boolean, reads: number},
 *   engineeringRepository: string|null,
 *   dismissedNotifs: Set<AdvisoryId>, expandedNotifs: Set<AdvisoryId>,
 *   _agingBands?: AgingReferenceBands|null, _agingLayout?: AgingLayoutState|null,
 *   blockerClustering: (BlockerClusterScan & {windowLabel: string})|null, _kpiExtendGrid?: {ref: unknown, grid: ThroughputBucket[]},
 *   coachHighlight: {chart: string, keys: string[], missing: string[]}|null
 * }} ForecastState
 */
/** @type {ForecastState} */
const state = {
  rawRows: [],
  csvParseErrors: [], // PapaParse results.errors for the current CSV (written by commitDataset: results.errors from parseCSVFromText, empty from the live-pull, GitHub Project and live-snapshot-restore paths; preserved across a same-dataset re-normalize); drives the parse-errors advisory (16j)
  rows: [],          // normalized
  keylessRows: [],   // status-history CSV rows with no issue key: in no count, read only to say what a bug figure lacks. Set in normalizeRows()
  filtered: [],      // after filters
  filteredNoDate: [], // after all filters EXCEPT the date range — basis for per-chart windows
  blockerClustering: null, // the Risk tab's blocked-episodes clustering as last rendered; the cluster-row click delegate reads it. Reset in beginNewDataset.
  causeTags: {},            // cause tags typed on blocked episodes, { [blockedEpisodeId]: string[] }; loaded per live dataset, carried by snapshots. Reset in beginNewDataset.
  causeTagsKey: null,       // the dataset identity the tags persist under (liveDatasetKey), null on CSV paths and snapshots saved before cause tags (tags then live for the session only)
  causeTagsReadIssue: null, // null | 'unreadable' | { dropped: n }: what the store read could not use, disclosed on the card footer
  columns: [],       // original column names
  // The raw text + name of the CSV CURRENTLY loaded (set on every parse: fresh
  // upload, cached reload, or snapshot restore). saveSnapshot reads these — NOT
  // the localStorage cache, which tracks the last UPLOAD only (loadSnapshot uses
  // persist=false so a snapshot view doesn't clobber it). Reading localStorage
  // would snapshot the wrong CSV after load-a-snapshot-then-save.
  currentCsvText: null,
  currentCsvName: null,
  filters: {},       // {colName: Set of selected values}
  filterableCols: [], // columns chosen for filtering
  dateRange: { from: null, to: null },
  // Per-chart date windows. chartId -> { from, to, preset } or
  // absent = follow the global dateRange. Lets one chart show a different time
  // window from its siblings without touching the global filter. Override
  // semantics: replaces the date range for that chart only; every other global
  // filter still applies. Session state (intentionally not persisted in snapshots).
  chartDateRanges: {},
  // The Monte Carlo sampling-basis window (AA's signature "brush"): a date range
  // the user drags on the MC card's throughput-over-time strip to choose WHICH
  // slice of history the forecast learns from — independent of the global filter
  // and of any KPI/chart. null = follow the global filter (legacy behaviour).
  // Session-only (like chartDateRanges); reset on every new dataset / Reset filters.
  // Applied ONLY on the MC pool path (buildMCPoolCounts → getMCForecastCounts).
  mcSamplingWindow: null,
  completionRule: 'statusCategory', // "Done column" is the most portable default: many boards leave Resolution blank or non-"Done" (it's sparse/absent on real exports), which made the old 'resolutionDone' default silently drop their whole completed cohort. User can still pick the stricter Resolution rules.
  abandonedRule: 'name',            // snapshot-NO-history degrade for the abandoned-vs-discarded split (commitment position decides it when a transition timeline or [CHART] TiS exists). 'name' = legacy resolution/status split | 'discarded' = make no waste claim without proof | 'abandoned' = treat every untraceable cancellation as waste. See crossedCommitment().
  inputFormat: 'snapshot',          // 'snapshot' (one row per issue, [CHART] Time in Status) or 'transitions' (one row per status change, Jira Cloud for Sheets "Status Transition.*" export). Set in normalizeRows(); drives the transition-timeline flow engine + missing-data banner. See `docs/SPEC-jira-data-capture.md` §3 and `docs/ARCHITECTURE.md`.
  slashDateOrder: 'mdy',            // 'mdy' (US month-first, the default + connector locale) | 'dmy' (day-first/EU). Resolved per-dataset by detectSlashDateOrder() over the raw rows; read by the numeric-slash branch of parseJiraDate. '05/06/2025' is genuinely ambiguous per-cell, so we vote across the whole column.
  slashDateDetection: 'none',       // how slashDateOrder was decided: 'none' (no numeric-slash dates) | 'mdy' | 'dmy' (a >12 value disambiguated it) | 'ambiguous' (numeric-slash dates exist but all fields ≤12 — defaulted to mdy) | 'conflicting' (both orders evidenced — inconsistent export). Drives the missing-data banner note.
  slashDateOverride: null,          // user's explicit M/d⇄d/M choice for the GUESSED cases (ambiguous/conflicting), set via the missing-data banner toggle and applied by detectSlashDateOrder (which RE-PARSES the dataset). null = follow detection. Persisted in the localStorage CSV cache + snapshots; cleared on a fresh upload / sample-data load. Ignored when detection is unambiguous (a >12 value already decided it). Never set on the live/ISO path.
  qualityMode: 'weekly',
  throughputPeriod: 'week',         // day | week
  throughputMovingAverage: false,   // the Throughput chart's optional moving-average line; session-only
  throughputMaDays: 14,             // its length in days; the Tweaks default, kept here as the typed safety net
  // breakdownBy is a GLOBAL lens applied across charts. Any chart that supports
  // splitting subscribes to this. 'none' (default) | 'type' (Issue Type) | 'label'
  // (Labels — many-to-many, so the same item can appear in multiple groups).
  // See getBreakdownGroups() for the partitioning logic and the shared palette.
  // Persisted to localStorage as 'flowDash.breakdownBy' so it survives reloads.
  breakdownBy: 'none',
  // Per-breakdown type selection (session-only, like chartDateRanges). A Set of
  // group keys the user has hidden via the Lead/Cycle chip legends. Shared GLOBALLY
  // across both cards: the scatters omit hidden groups' coloured series, and the
  // histograms pool ONLY the visible groups into their single aggregate distribution
  // (percentiles recompute on the selection). Empty = all groups shown. Cleared when
  // the breakdown dimension changes (keys differ) or a new dataset loads.
  breakdownHidden: new Set(),
  // Split-view lens for the >1-group scatter. Session-only (like
  // breakdownHidden: resets naturally per session, never persisted to
  // localStorage), shared GLOBALLY across the Lead and Cycle cards. 'combined'
  // (default) = one overplotted multi-dataset canvas; 'split' = the
  // small-multiples grid. Read by renderTimeScatter's >1-group branch; flipped
  // by the Combined|Split header toggles on both cards (11-rendering.js).
  scatterSplitView: 'combined',
  // The repository shown where a source's repositories show one at a time, by nameWithOwner: the three
  // engineering cards on a Project, the Deployment Frequency card on a combined repository load. Session-only,
  // never persisted; null, or a repository no longer loaded, shows the first member.
  engineeringRepository: null,
  // Per-card MC override on top of the global breakdown lens. '__all' (default)
  // means MC ignores the per-card narrowing and uses aggregate throughput; any
  // other value is a group key (e.g. 'Story' for type-breakdown) and MC
  // simulates only that group's history. Reset to '__all' whenever the
  // breakdown mode changes, since group keys are mode-specific.
  mcForecastGroup: '__all',
  // Retain only confidence bounds per parent; session-only, reset for each dataset.
  parentForecastMemo: new Map(),
  epicConfidence: 85,
  epicFilter: 'all',
  epicInspector: null,
  // Per-refresh memo for the GLOBAL completed cohort and its derived lead/cycle series, dropped by applyFilters(). Shape: { ref, config, completed, lead, cycle: Map<boolean, result> }. Session-only, never saved.
  cohortMemo: null,
  // Sprint-commitment forecast horizon (weeks). 1-4: the Scrum Guide caps a
  // sprint at one month, so this covers every valid Scrum cadence. Feeds
  // renderMCSprintCommitment's sprintDays = mcSprintWeeks * 7.
  mcSprintWeeks: 2,
  // Answer-first redesign: whether the Forecast card's "How this was computed"
  // disclosure (the sampling strip + past-delivery histogram, folded below the
  // two result columns) is open. Session-only UI pref — always loads closed,
  // reflected onto fresh markup on rebuild (see renderDashboard's state-reflection
  // block) so an open fold survives a dashboard rebuild.
  mcEvidenceOpen: false,
  // What-if pace multiplier (AA's "Scale Throughput By X"): scales the SAMPLED
  // daily counts (0.5 = half the team away, 1.2 = 20% faster with help). 1 = off.
  // The basis histogram and the sample-size guards always read UNSCALED history —
  // a what-if changes the scenario, not the evidence. Session-only: reset on every
  // new dataset in beginNewDataset, never persisted.
  mcThroughputScale: 1,
  // Split-rate range on the WHEN forecast (FocusedObjective-style affordance on top of
  // the ranged-scope draw): each sim inflates its backlog by a factor drawn from
  // [lo, hi]. {lo:1,hi:1} = off. Like the what-if pace knob it is a SCENARIO, not
  // evidence — the gates/basis stay unscaled. Session-only: reset on every new dataset
  // in beginNewDataset and on Reset filters, never persisted.
  mcSplitRate: { lo: 1, hi: 1 },
  // Sample-size thresholds for the MC guard, counted in DAYS of
  // covered history on the fixed daily sampling basis
  // (RESEARCH-monte-carlo.md §5.4). < disable: no forecast, just an explanation.
  // < warn: forecast renders with a yellow warning above. The row gates (6/10
  // completed items) are usually the binding constraint.
  mcDisablePeriods: 14,
  mcWarnPeriods: 28,
  // SLE confidence level. Default 85 is canonical in
  // the literature (KSI/KSD). Selectable from {70, 85, 95, 98} via an inline
  // picker on the SLE tile. Persisted to localStorage so the user's choice
  // survives reloads.
  sleConfidence: 85,
  // Which percentile markers are visible on the Lead-Time / Cycle-Time
  // distribution strips. P50/P70/P85/P95/P98 render as dot markers; the toggle
  // state is shared across both strips. Default visibility: 50/85/95/98 on, 70
  // off so it doesn't crowd the spine on first view. Persisted as a serialised
  // object alongside the SLE confidence.
  distVisible: { p50: true, p70: false, p85: true, p95: true, p98: true },
  // Abandoned-tile concentration cutoff. When >= this
  // share of cancelled items belong to a single Type or Label, the tile
  // surfaces the composition insight as its primary diagnostic. Below the
  // cutoff, we fall through to the trend.
  // Tweakable (range 30–70%).
  abandonedConcentrationThreshold: 50,
  // Demand-vs-Capability thresholds. The ratio is
  // throughput / arrival rate, averaged over the last dcWindow periods.
  // green >= dcGreenRatio       capacity comfortably meets demand
  // amber dcAmberRatio..green   slight under-delivery (use signal not alarm)
  // red < dcAmberRatio          persistent under-delivery (capacity gap)
  // Tweakable.
  dcGreenRatio: 0.95,
  dcAmberRatio: 0.80,
  dcWindow: 4,
  // Blocker age-bucket boundaries. The last bucket is
  // implicit and open-ended (14+ by default). Tweakable.
  blockerAgeBuckets: [3, 7, 14],
  activeTab: 'now',                 // 'now' (standup prep) | 'risk' (retro prep) | 'forecast' (planning) | 'coach' (guidance) | 'usage' (desktop only) — persisted to localStorage; validated on read against TAB_IDS
  coachView: 'findings',            // 'findings' (fired signals) | 'guides' (the explanation library) — persisted to localStorage as flowDash.coachView
  coachGuideSel: 'lead-time',       // id of the guide the Guides view is reading; a COACH_GUIDES id, validated on read against COACH_GUIDE_IDS — persisted to localStorage as flowDash.coachGuideSel
  coachHighlight: null,             // session-only: the chart a coach chat Show me press opened, {chart, keys, missing}: the item keys ringed on it and the action's keys it no longer plots. Cleared by clearCoachHighlight on refresh(), a breakdown chip toggle and a new conversation
  snapshotRestoreInProgress: false, // set true by loadSnapshot around its synchronous re-parse, so renderDashboard skips the localStorage activeTab read (which would otherwise clobber the snapshot's captured tab — the parse runs synchronously, mid-restore)
  // Set ONLY by parseCSV (the genuine user-upload entry) immediately before its
  // synchronous hand-off into parseCSVFromText, and consumed at the top of the parse
  // callback — so the csv_uploaded usage event fires on parse SUCCESS only (a junk file
  // that dead-ends at the zero-rows guard is not an upload), and never for the other
  // parseCSVFromText callers (sample / snapshot restore / cached rehydration / the
  // date-order re-parse). `persist` can't discriminate those: the date-order re-parse
  // also persists. Session-only, never saved.
  uploadEventPending: false,
  _panelReturnFocus: null,          // element focus is restored to when the item-detail / blocked-items modal panel closes (the control that opened it). Set in activatePanelA11y, consumed in closeItemDetail.
  systemLTExcludeUnworked: false,   // Toggle for the Cycle Time card only: when true, items with no recorded post-commitment time in status (i.e. resolved straight from To Do, no active or wait time) are dropped from the Cycle Time scatter and histogram. Default false so skipped-In-Progress tickets stay visible at near-zero days. Scope is intentionally narrow — Wait Time and Flow Efficiency use the full cohort regardless, because those items are valid data points (their wait = 0, their FE = 0). Field name kept for snapshot backward-compat with older saves.
  childSplitExclusion: 'by-level',  // a CHILD_SPLIT_EXCLUSIONS value: which sub-tasks delivery metrics leave out (isExcludedChildSplit)
  excludeContainers: true,          // default-on: exclude parent items (isContainerRow) from delivery metrics
  detectedStatusIds: [],            // populated from CSV: [{id, totalDays, count, name}]. TiS path: id is numeric, totalDays computed from [CHART] Time in Status. No-TiS fallback path: id is the status name string, totalDays = 0 (no time in status data) and the entry carries fromStatusColumn:true (the override panel's discriminator)
  statusCategoriesById: {},         // {statusId: 'todo'|'active'|'wait'|'done'|'abandoned'} — DERIVED from workflowDefinition (see deriveStatusCategoriesFromStages); drives Active Time / Flow Efficiency / aging cohort categorisation
  statusInferenceMeta: {},          // {statusId: {category, confidence:'high'|'medium'|'low'|'none', source:'column'|'id'|'name'|'board'|'degrade', flag}} — HOW each category was inferred (inferCategoryForStatus); drives the onboarding review card's "worth a glance" count. Pre-override (set in normalizeRows)

  workflowDefinition: { stages: [], commitmentStageIndex: 0, doneStageIndex: 0 },  // ordered stages; source of truth for statusCategoriesById. Seeded one-stage-per-category in normalizeRows; the editor reorders it
  stageIndexOf: () => null,         // statusKey → left→right stage index (null=unknown); rebuilt with workflowDefinition. Default returns null so consumers degrade before first parse
  statusIdNames: {},                // {statusId: 'To Do'} — learned from rows where current Status ID matches, else empty
  statusOverridesStorageKey: 'flowDash.statusCategoryOverrides.v1',  // repointed per-workflow in normalizeRows (see computeStatusSignature); this is the pre-detection default + legacy key
  pendingStatusOverrides: null,     // transient: a snapshot restore stashes its overrides here so normalizeRows can persist them under the snapshot's OWN workflow key, then clears it
  workflowDefStorageKey: 'flowDash.workflowDefinition.v1',  // repointed per-workflow in normalizeRows alongside statusOverridesStorageKey; persists the stage editor's full ordered definition
  workflowConfirmedStorageKey: 'flowDash.workflowConfirmed.v1',  // set ONLY by persistWorkflowDefinition (genuine user confirm); a snapshot restore writes workflowDefStorageKey via a raw setItem and must NOT flip the badge
  pendingWorkflowDefinition: null,  // transient: a snapshot restore stashes its workflow definition here so normalizeRows persists it under the snapshot's OWN workflow key, then clears it (mirrors pendingStatusOverrides)
  pendingGithubLabelTypes: null,    // transient: a snapshot restore stashes its GitHub label-to-type mapping here for normalizeRows to adopt, then clears it (mirrors pendingWorkflowDefinition)
  liveBoardConfig: null,            // LIVE Jira path ONLY: the reshaped {columns, statusMeta} from the chosen board (jiraBoardConfigToShape). The API knows the TRUE board (ordered columns incl. empty + Jira categories), so normalizeRows seeds the workflow from THIS instead of inferring it — CSV can only infer (the API≠CSV data-quality boundary). SESSION-scoped + consume-MANY (unlike the consume-ONCE pendings above): normalizeRows reads it on EVERY run so a stage-edit's re-normalize re-seeds the same board (a one-shot flag would drop the edit). Written by commitDataset from what each source passes: null from every CSV entry and GitHub Project read, the stored board from a live-snapshot restore, so the CSV path stays byte-for-byte unchanged
  githubProject: null,              // GITHUB PROJECT path ONLY: the loaded Project's identity and its disclosures — {id, owner, number, title, statusFieldId, statusOptions, exclusions, missingFields, history, ciPermissions, ciBudgetReset}, straight from githubProjectToSnapshot (00-saved-github.js), plus repositories: the repositories its issues and pull requests live in, most items first, each {id, nameWithOwner} and, once read, its pull request review and deployment evidence (engineeringFlow; a Project saved before that read has none); a Project stored before revert and CI evidence was read restores without the last two, and one published or saved before its merged pull requests were read carries mergedNotRead: true in their place. ciPermissions names the accounts withholding the Checks, Actions or Commit statuses grant (a Project read before commit statuses restores with statusesMissing null), or why the installations could not be read; legacyLabelDefaults is true only on a Project restored from a Snapshot saved before the work item type vocabulary, or from one saved again from such a view, whose labels use LEGACY_GITHUB_LABEL_TYPES as selected by githubIssueLabelConfig(...).defaults; ciBudgetReset is the instant GitHub's REST budget comes back when some pull request's CI evidence is still owed, else null. null on every other source. It is the ONLY record of which content classes were excluded, which fields are unavailable, and what the Status history read could and could not place (history: the GITHUB_HISTORY_COUNTS, each a whole number); nothing downstream re-derives those counts from the rows, because the excluded items HAVE no rows and a foreign Project's moves leave no trace in them.
  githubRepository: null,          // Single or combined repository identity, read coverage, mergedPullRequests summary, ciPermissions, ciBudgetReset and each repository's pull request review and deployment evidence (engineeringFlow, whose `changes` an older Snapshot lacks), persisted in Snapshots; no automatic CI retry; null for every other source.
  githubRepositoryPicker: { generation: 0, repositories: [], selected: [] }, // Session-only installed repository choices.
  githubLabelTypes: null,           // GITHUB PROJECT path ONLY: {projectId, map} — the loaded Project's label-to-type mapping (a Map of trimmed, lower-cased label → type, '' meaning "not a type") that mapNormalizedIssueFields applies to items with no native issue type; null means the defaults alone
  githubLoad: { generation: 0, busy: false, ciRetryBusy: false, ciRetry: null, stagedRead: null, continuationGeneration: 0, continuationDraft: null, continuationSaving: false },   // Session-only: generation fences retry results across loads/ejects; busy belongs to foreground GitHub reads, ciRetryBusy to an outstanding retry until settlement, ciRetry holds the scheduled retry ({at, timer}) or null, and stagedRead the Project or repository read's run after the dashboard shows: merged pull requests, then its repositories' reviews and deployments, then CI results (null when none runs). Never persisted.
  githubSignInGeneration: 0,        // Bumped per Connect and Disconnect; an outcome from an older sign-in paints nothing. Session-only, never saved
  githubOfflineFlow: null,          // The sign-in generation whose startup check left the saved sign-in unconfirmed or absent (a `show` or `offer` start), or null. Session-only, never saved
  githubUserId: null,               // The verified GitHub account ID for this sign-in.
  githubLogin: null,                // The connected GitHub login (not a secret; shown on the card), or null. Session-only, never saved; the user access token never reaches the page
  liveActive: false,                // LIVE Jira path ONLY (desktop): true while live-pulled data is the showing dataset — the ONE gate for the persistent "Change board / Disconnect" header chip (renderLiveBoardControl). Written by commitDataset: true from liveIngestOutcome (board AND project-fallback live pulls — unlike liveBoardConfig, which is null on the fallback path), false from every other source, so CSV import / snapshot restore / sample-data all hide the chip for free. NOT keyed on currentCsvName's " (live)" suffix (a derived string is fragile) nor on liveBoardConfig (null on the fallback live path)
  liveCredentialStatus: null,       // Native-only, non-secret remembering/cleanup outcome; rendered outside the dashboard's replaceable subtree.
  liveCredentialGeneration: 0,     // A later connect or disconnect fences stale restore/reply/channel messages.
  liveOfflineCopies: { jira: null, 'github-project': null },   // Each source's newest saved copy offered from the start screen: {id, name, pulledAt, account, accountKey}, or null. Session-only, never saved
  liveSavedPullShown: null,         // The saved copy on screen, {id, key, accountKey, record, rawRows}; it counts only while rawRows is the showing dataset's. Session-only, never saved
  boardCopiesWithdrawn: new Set(),  // Ids of saved copies a deletion has withdrawn, so a pending open of one yields; a later save of that board removes its id. Session-only, never saved
  boardCopies: null,                // The saved copies the Boards switcher lists, as listBoardCopies last read them; null until the first read. Session-only, never saved
  boardShown: null,                 // The board on screen, {id, rawRows}; it is current only while rawRows is the showing dataset's. Session-only, never saved
  boardSync: null,                  // The saved copy on screen that loads fresh by itself once its source answers (01i-board-sync.js): {id, step, timer, running, ended, completion}, or null. Session-only, never saved
  githubSavedSignIn: null,          // The `saved` value of the last GitHub sign-in status the card painted, or null before the first. Session-only, never saved
  liveLoadGuardToken: 0,            // Owner of the current Jira/GitHub load guard; retired on Jira disconnect.
  liveLoading: false,               // Shared re-entrancy guard for Jira and GitHub loads; Disconnect retires only Jira's owner. Session-only, never saved
  liveCancelRequested: false,       // Set by the Cancel button; gates the cancelled-result branch. Session-only, never saved
  // Monotonic load-generation counter. A finishing live pull must not clobber a dataset the
  // user loaded WHILE it was in flight (a CSV upload, a snapshot restore) — Cancel only covers the
  // user-initiated case. Bumped by commitDataset on the SUCCESS path of every non-live dataset commit
  // (a CSV entry, a Snapshot restore, a GitHub Project read), never for the live Jira commit itself;
  // a Jira load's isCurrent predicate captures it at the start and liveIngestOutcome re-checks it
  // after each await, discarding the pull if a different dataset won the race in the meantime.
  // Session-only, never saved.
  loadGeneration: 0,

  showRetiredStatuses: false,       // stage editor: when false (default), status cards with 0 current tickets (historical/renamed/other-board statuses the changelog keeps forever) are COLLAPSED so the editor shows the live workflow — a real board has ~7 occupied of ~27 historical. Opt-in toggle reveals them for history clean-up. Session-only
  charts: {},
  // Deferred in-viewport chart builds use ONE per-chart record keyed by chart
  // name → { built, observer, idleRebuild }.
  // Folds the three former parallel stores (a chartBuilt Set + chartObservers
  // and idlePrebuild objects) into a single runtime sidecar of CHART_REGISTRY,
  // so each deferred chart's whole build state lives in one place and the
  // race-resolution invariants are LOCAL to the record (see deferChartBuild /
  // runIdlePrebuildSlice in 17b-chart-mount.js and destroyChart in 17c-chart-lifecycle.js). Fields:
  //  • built — has this chart been BUILT at least once for the current dataset?
  //    Once true a chart ALWAYS re-renders eagerly: a later refresh() never
  //    re-defers an on-screen chart; upsertChart() then morphs it in place.
  //    Preserved across destroyChart (a destroyed-then-rebuilt chart morphs,
  //    never re-defers) — only the per-dataset reset clears it.
  //  • observer — its pending in-viewport IntersectionObserver (or null),
  //    disconnected + nulled the instant the chart builds by either path.
  //  • idleRebuild — its queued silent-build closure (or null), drained one
  //    chart per browser-idle slice (runIdlePrebuildSlice) so the first scroll
  //    finds the chart ready instead of constructing it during that scroll.
  //    Builds are always silent; motion belongs to
  //    interaction: the in-place morph (upsertChart) and the
  //    evidence fold's rise (playChartRise).
  // Records are created lazily as charts defer; the whole map is reset per
  // dataset (beginNewDataset) — a new CSV starts the user at the top,
  // so every chart re-defers from scratch.
  chartRuntime: {},
  // The missing-data banner has a collapsed default state with a
  // "How do I fix this?" expansion. Persisted in memory only — it's a
  // per-session preference, not a workspace setting worth saving.
  missingDataBannerExpanded: false,
  workflowConfigBannerExpanded: false,
  cfdAdvisoryBannerExpanded: false,
  bulkMigrationBannerExpanded: false,
  partialTransitionBannerExpanded: false,
  multiProjectBannerExpanded: false,
  offBoardBannerExpanded: false,
  livePartialBannerExpanded: false,
  boardDisclosureExpanded: false,
  headerRecognitionBannerExpanded: false,   // header-recognition advisory
  dateParseBannerExpanded: false,           // date-parse (localized months) advisory
  charsetBannerExpanded: false,             // charset/mojibake (non-UTF-8) advisory
  scrumBoardBannerExpanded: false,          // Scrum-board disclosure
  subtaskRollupBannerExpanded: false,       // sub-task/parent rollup advisory
  exportRecencyBannerExpanded: false,       // export-staleness advisory
  leftCensoredBannerExpanded: false,        // truncated-history advisory
  // LIVE Jira path ONLY (desktop): { failed: N } when a pull dropped some issues (per-issue
  // changelog fetch failures) and rendered the survivors; null otherwise. Drives the
  // live-partial tray advisory (computeLivePartialAdvisory). Cleared for EVERY dataset in
  // beginNewDataset, then re-set on the live path AFTER that reset, so CSV / snapshot /
  // sample-data loads always clear it.
  livePartial: null,
  // Advisory collapse state for the notifications tray (see isNotifCollapsed).
  // Two deviation-from-default sets, both session-only and CLEARED on every new dataset (see
  // beginNewDataset) so a different dataset's caveats are never pre-dismissed and each surfaces
  // at its fresh-load default — the "no silent caveats" honesty contract. A same-data reload (the
  // date-order re-read or a live Refresh) carries them instead (see captureNotifChoices):
  //   • dismissedNotifs — startsInline advisories the user X'd into the bell (inline by
  //     default; only 'board-disclosure' declares startsInline in the ADVISORIES table).
  //   • expandedNotifs — every other advisory the user expanded inline (bell-first by default).
  dismissedNotifs: new Set(),
  expandedNotifs: new Set(),
  // Whether the left Filters drawer is open. Recorded here so a plain refresh()
  // (which doesn't rebuild the controls markup) preserves it, while a full
  // renderDashboard (new CSV / snapshot restore) starts closed — reset in
  // beginNewDataset alongside the other per-dataset session state.
  filtersDrawerOpen: false,
  // Whether the KPI clusters have risen in for the current dataset. Prevents
  // the stagger from re-firing on renderKPIs() calls that aren't the first
  // data load (SLE confidence picker, dist-toggle). Reset per dataset in
  // beginNewDataset alongside the chart-animation ledgers.
  kpiHasRisen: false,
  // Current headline and return destination; never persisted or a metric cache.
  _headlineDetail: null,
  // Appearance preferences — persisted to localStorage.
  // theme: 'dark' (default) | 'light' | 'system' (follows the device)
  // cvdPalette: false (default) | true; swaps breakdown and workflow category colours,
  //   and uses an Okabe-Ito blue-to-orange scale for percentile and application-state colours.
  theme: 'dark',
  cvdPalette: false,
  // The desktop's Omarchy theme: `theme` stays the saved preference, and a palette in force decides the mode
  // through effectiveTheme(). `available` is set once at startup; `missedRead` remembers one non-theme read;
  // `reads` numbers each theme read so only the newest issued one may apply.
  omarchyLook: { available: false, follow: true, palette: null, missedRead: false, reads: 0 },
  // Light dashboard personalization: per-cluster tile order + a hidden-id
  // list, applied in renderKPIs via applyLayout (13c-headline-tiles.js) — a pure
  // reshuffle of the already-built KPI groups, never a metric change. version
  // gates the loader (11-rendering.js) so a malformed/future-shaped save is
  // ignored rather than adopted. Persisted to localStorage as 'flowDash.layout'.
  layout: JSON.parse(JSON.stringify(DEFAULT_LAYOUT)),   // deep clone — see DEFAULT_LAYOUT above
  // Whether the KPI reorder/hide UI is active. Session-only — always loads off,
  // never persisted, so a saved layout applies silently and the edit affordance
  // itself doesn't linger across reloads.
  customising: false,
  // Transient: the saved id the tray's Restore handler (25-init.js) just unhid.
  // renderHiddenTilesTray consumes it on the render that follows the press so that,
  // when that tile cannot be built right now, the tray says nothing came back and
  // why instead of the chip simply vanishing.
  hiddenTrayNotice: null,
  // DESKTOP Usage view, session-only and never persisted: whether it is open, the store's extent and the decoded
  // summary of the selection (from usage_extent and usage_summary, or the failure that left the file unreadable), the
  // viewer's range and runtime, repository and branch filters the summary is asked for, the Compare pick and
  // the cost trend's period.
  usage: {
    open: false,
    subview: 'overview',                      // 'overview' | 'delivery' | 'activity': the sub-view shown; kept across a close and a scope reset, never persisted
    readSeq: 0,                              // bumped by each read or regenerate; a superseded answer is dropped
    extent: null,                            // what usage_extent last answered of the store; a close or a failed read drops it
    summary: null,                           // the decoded summary the figures paint from, under its query's key; null until the open's first reply, and after a close or a failure
    summarySeq: 0,                           // bumped by each summary request; only the latest request's reply paints
    summaryKey: '',                          // the key of the latest summary request, answered or not
    unreadable: null,
    firstRead: 'idle',                       // 'idle' | 'wanted' | 'asked': whether the reader's opening may start the first read of the logs, and whether it was asked for or is no longer needed
    regenerating: false,                     // whether a usage_regenerate run is under way, launch's included
    refreshing: false,                       // whether the shown figures are being read again behind them (usageRefreshFigures); a new read drops it
    refreshDue: false,                       // whether a run ended while an opening read was on its way, so an empty file is read again, or the figures once they show
    run: { fileLine: 'Usage file: not run this session.', folderLines: [], message: '', isError: false }, // the latest run's lines for the Usage settings (folderLines: Claude Code, Codex, Antigravity), kept so launch's run shows once the view is built
    refreshFailure: null,                    // { failure }, the rejection a launch or Regenerate run last got, or null; a new run or a failed refresh clears it, and so does showing it once the file is read
    range: { preset: '30d', from: null },   // '7d' | '14d' | '30d' | 'all' | 'from' (from: a local-midnight Date)
    runtime: USAGE_FILTER_ALL,               // or a runtime name (01e-usage-model.js)
    repo: USAGE_FILTER_ALL,                  // or a name
    repoSeeded: false,                       // whether this board's opening already picked its repository; a scope reset clears it
    sankeyOtherOpen: false,                  // whether Token flow shows Other by reason; a scope reset closes it
    tokenFlowPainted: null,                  // { summary, read }: the pair Token flow last painted, so Other reasons repaint the same figures; a clear drops it
    branch: USAGE_FILTER_ALL,                // a pick stays across Range and Tool changes; only a repository change and a scope reset clear it
    branchSearch: '',                        // the Branch combobox draft, cleared on cancellation or a new selection
    branchChoices: [],                       // the loaded branches with usage in the selection, as the summary and its pages last listed them
    branchShown: [],                         // the combobox options in display order, excluding All branches
    branchSearchPage: null,                  // { search, items, total }: the branches a search matches while some are unloaded, as usage_page answered them
    pages: new Map(),                        // each long list's page state, { seq, loading, error }, by list; usageResetPages clears it
    pageSeq: 0,                              // bumped by each page request and each change of a list's scope, never reset; only the list's latest seq applies
    session: null,                           // the open Largest sessions row's session id, or null; names file content, so a close drops it
    costDay: null,                           // the local day opened from Cost trend, its origin and its separate session selection
    sessionsShown: [],                       // the session ids the list last showed; its row buttons index it, and a close drops it
    pullRequests: { generation: 0, status: 'idle', offline: false, repository: null, choices: [], installationId: null, read: null, error: '', activeRead: null }, // status: 'idle' | 'loading' | 'updating' | 'ready' | 'unavailable'; 'updating' shows a confirmed or saved list during refresh
    compare: { mode: 'off', from: null, to: null }, // 'off' | 'previous' | 'between' (from, to: the custom period's local-midnight Dates)
    selectedPr: null,                        // the id of the pull request the Delivery & PRs Inspector shows, or null; a pull request reset clears it
    prTable: { search: '', aboveP85: false, sortKey: 'merged', sortDirection: 'descending', rows: [], total: 0 }, // the pull request table's search, quick filter and sort; only the sort survives close
    costPeriod: 'day',                      // the cost trend's granularity: 'day' | 'week' | 'month'; survives close
    dailyMetric: 'cost',                     // the daily chart's metric: 'cost' | 'tokens' | 'turns'; survives close
  },
};

// Merge TWEAK_DEFAULTS over state. Inline state defaults above are kept as a
// safety net in case TWEAK_DEFAULTS is somehow missing a key. The clone keeps the
// Tweaks panel from writing through to the defaults.
Object.assign(state, structuredClone(TWEAK_DEFAULTS));

// The mode on screen: a palette in force decides it, then System follows the device; the saved state.theme is never overwritten.
/** @returns {string} */
function effectiveTheme() {
  if (state.omarchyLook.palette) return state.omarchyLook.palette.mode;
  // System follows the device's colour scheme, read on demand so loading the script never touches matchMedia.
  if (state.theme === 'system') return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  return state.theme;
}

// The loaded source's own name, or '' when nothing is loaded. Only the live Jira ingest appends
// " (live)" to currentCsvName, so it is stripped for that source alone; a CSV file's name and a
// GitHub Project's title are their own.
function loadedSourceName() {
  const name = String(state.currentCsvName || '').trim();
  const jiraLive = state.currentCsvText == null && !state.githubProject && !state.githubRepository;
  return jiraLive ? name.replace(/\s*\(live\)\s*$/i, '') : name;
}

// Where a Project or repository read's run after the dashboard stands. 'saved' is a restored Snapshot, which runs no read.
/** @returns {'reading'|'stopped'|'signed-out'|'failed'|'saved'} */
function githubStagedReadPhase() {
  return state.githubLoad.stagedRead?.phase ?? 'saved';
}

// Whether the loaded Project, or any repository of the loaded read, still waits for its merged pull requests.
function githubMergedNotRead() {
  return state.githubProject?.mergedNotRead === true
    || (!!state.githubRepository && githubRepositoryMembers(state.githubRepository).some(member => member.mergedPullRequests.kind === 'notread'));
}

// Why the merged pull requests are not read, in any phase but reading, which each reader words itself.
/** @param {string} githubSource */
function githubMergedNotReadSentence(githubSource) {
  return /** @type {Record<string, string>} */ ({
    stopped: `You stopped reading from GitHub before merged pull requests were read. Load the ${githubSource} again.`,
    'signed-out': `Reading from GitHub stopped because the GitHub sign-in ended. Connect with GitHub, then load the ${githubSource} again.`,
    failed: `Reading from GitHub stopped before merged pull requests were read. Load the ${githubSource} again.`,
    saved: `This Snapshot was saved before merged pull requests were read. Load the ${githubSource} again.`,
  })[githubStagedReadPhase()];
}

// Per-chart render payload for inline afterDraw plugins (percentile overlays,
// MC markers…). Inline plugins are FIXED at chart creation in
// Chart.js — a closure over render-scoped data would go stale the moment
// upsertChart morphs the instance instead of recreating it. So plugins read
// chartRenderPayload[name] (refreshed by the renderer on EVERY pass, before
// mount/morph) rather than closing over their build-time arguments.
/** @type {ChartRenderPayload} */
const chartRenderPayload = {};
