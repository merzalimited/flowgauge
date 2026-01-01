// Out-of-scope row rules and presentation dependencies; metric producers and consumers are checked bodies.
type MetricWorkflowConfig = Pick<ForecastState, 'completionRule'|'abandonedRule'|'inputFormat'|'statusCategoriesById'|'statusCategoriesKeyedByName'|'inferredCategoryBaseline'>;
type MetricWorkflowMapKey = 'statusCategoriesById'|'inferredCategoryBaseline';
interface MetricWorkflowOptions { workflowConfig?: MetricWorkflowConfig; }
interface MetricSample { row: NormalizedIssue; value: number; }
interface LeadTimeSeriesResult { readonly series: readonly MetricSample[]; readonly totalCompleted: number; }
interface CycleDatasetFacts { hasAnyTis: boolean; hasTodoCategorised: boolean; inputFormat: 'snapshot'|'transitions'; }
interface CycleTimeSeriesOptions extends MetricWorkflowOptions {
  rows?: readonly NormalizedIssue[];
  excludeUnworked?: boolean;
  precomputed?: CycleDatasetFacts;
}
interface CycleTimeSeriesResult extends LeadTimeSeriesResult {
  readonly completed: readonly NormalizedIssue[];
  readonly noTodoCategorised: boolean;
  readonly computableCount: number;
  readonly excludedCount: number;
  readonly skewExcludedCount: number;
  readonly unreadableExcludedCount: number;
  readonly negativeExcludedCount: number;
  readonly contradictoryExcludedCount: number;
  readonly contradictoryTotalExcludedCount: number;
  readonly unworkedExcluded: number;
  readonly availability: number;
  readonly available: boolean;
}
type CycleUnavailableReason = null|'no-completions'|'no-todo-category'|'below-coverage';
interface CohortMemo {
  ref: readonly NormalizedIssue[];
  config: MetricWorkflowConfig & Readonly<Record<string, unknown>>;
  completed: readonly NormalizedIssue[];
  lead: LeadTimeSeriesResult|null;
  cycle: Map<boolean, CycleTimeSeriesResult>;
}
type ActiveDefectCounts = { unreadable: number; negative: number; contradictory: number; };
interface FlowEfficiencyInputs extends MetricWorkflowOptions {
  completed: readonly NormalizedIssue[];
  activeByRow: ReadonlyMap<NormalizedIssue, number|null>;
  cycleByRow: Map<NormalizedIssue, number>;
  cycleAvailable: boolean;
}
type FlowEfficiencyResult = {n: number; skewExcludedCount: number; activeDefectCounts: ActiveDefectCounts} &
  ({computable: true; pct: number} | {computable: false; pct: null});
type PercentileLadder = { p50: number; p70: number; p85: number; p95: number; p98: number; };
type LeadHeadlineValues = {leadMedian: null; leadP85: null; leadDist: null} |
  {leadMedian: number; leadP85: number; leadDist: PercentileLadder};
type CycleHeadlineValues = {cycleMedian: null; cycleP85: null; cycleDist: null} |
  {cycleMedian: number; cycleP85: number; cycleDist: PercentileLadder};
type LeadHeadlineResult = {leadSeries: readonly MetricSample[]; leadUnit: DurationUnit; leadN: number} & LeadHeadlineValues;
type CycleHeadlineResult = {
  cycleStats: CycleTimeSeriesResult; cycleAvailable: boolean; cycleReason: CycleUnavailableReason;
  cycleUnit: DurationUnit; cycleValues: number[]; cycleN: number; cycleAllZero: boolean;
} & CycleHeadlineValues;
interface HeadlineDurationInput extends MetricWorkflowOptions {
  rows: readonly NormalizedIssue[];
  allRows: readonly NormalizedIssue[];
  inputFormat: 'snapshot'|'transitions';
}
interface HeadlineSettings {
  throughputPeriod: unknown;
  sleConfidence: 70|85|95|98;
  inputFormat: 'snapshot'|'transitions';
  isGithubProject: boolean;
  trendWindowDays: unknown;
  dcWindow: unknown;
  dcGreenRatio: unknown;
  dcAmberRatio: unknown;
  abandonedConcentrationThreshold: unknown;
}
interface HeadlineInput {
  rows: readonly NormalizedIssue[];
  allRows: readonly NormalizedIssue[];
  rowsBeforeDateFilter?: readonly NormalizedIssue[];
  settings: HeadlineSettings;
  workflowConfig: MetricWorkflowConfig|undefined;
  now: Date;
  coverageCutoffMs: number;
  coverageFloorMs: number|null;
}
type MetricTileContext = ReturnType<typeof computeHeadlineFigures>;
interface MetricTile {
  id: string; label: string; value?: string|number|SafeHtml; unit: string; cls: string; tip: string;
  caption?: string|SafeHtml; context?: string; coachGuide?: string; coachLink?: string; action?: string|null;
  toolbar?: string|SafeHtml; distribution?: PercentileLadder|null; scaleMax?: number; showChips?: boolean;
  distEmptyMsg?: string; diagnostic?: string|SafeHtml;
}
interface TrendCopy { caption: string|SafeHtml; context: string; }
interface ValueTrendBucket { date: Date; values: number[]; n: number; }
interface RatioTrendBucket { date: Date; activeMs: number; cycleMs: number; n: number; }
interface LevelTrendBucket { date: Date; wipMs: number; periodMs: number; n: number; }
interface ShareTrendBucket { date: Date; num: number; den: number; n: number; }
type TrendBucket = ValueTrendBucket|RatioTrendBucket|ShareTrendBucket|LevelTrendBucket;
type TrendStatKind = 'median'|'p85'|'ratio'|'share'|'level';
interface RatioTrendSample { row: NormalizedIssue; active?: number|null; cycle?: number|null; }
interface KpiTrend {
  direction: 'flat'|'up'|'down'; sentiment: 'flat'|'neutral'|'improving'|'regressing';
  delta: number; deltaPct: number|null; currStat: number; priorStat: number; currN: number; priorN: number;
  sparkBuckets: {date: Date; stat: number|null; n: number}[];
  deltaMode: 'pct'|'pp'|'abs'; window: number; statKind: TrendStatKind; goodWhenDown: boolean|null;
}
interface TrendBucketOptions { grid?: readonly ThroughputBucket[]; period?: unknown; cutoffMs?: number; }
interface TrendOptions {
  perBucketFloor?: number; minPoolN?: number; flatTol?: number; deltaMode?: 'pct'|'pp'|'abs'; partial?: boolean;
  goodWhenDown?: boolean|null; window?: number;
}
interface AbandonedSignalOptions extends MetricWorkflowOptions { concentrationThreshold?: unknown; }
interface AbandonedTrend { prevRate: number; currRate: number; deltaPp: number; direction: 'flat'|'up'|'down'; prevWindow: number; currWindow: number; }
interface AbandonedComposition { kind: 'type'|'label'; key: string; count: number; share: number; total: number; }
interface AbandonedSignals { count: number; rate: number|null; trend: AbandonedTrend|null; composition: AbandonedComposition|null; primary: 'composition'|'trend'|'none'; }
type BlockedHistoryResult = {blockedHistAvailable: true; blockedHistSentence: string; blockedHistContext: string} |
  {blockedHistAvailable: false; blockedHistSentence: string; blockedHistDamaged?: true};

interface QualityDeliveryDependencies {
  completedRowsOf: typeof getCompleted; isCompleted: typeof isCompleted; isCancelled: typeof isCancelled;
  completionDateOf: typeof getCompletionDate; statusCategoryOf: typeof effectiveStatusCategory;
}
interface QualityReturnedDependencies {
  inputFormat: 'snapshot'|'transitions'; stageIndexOf: ForecastState['stageIndexOf'];
  categoryOf: (status: string) => unknown; completionDateOf: typeof getCompletionDate;
}
type QualityCiPermissions = {unreadable: string; checksMissing?: never; actionsMissing?: never; statusesMissing?: never} |
  {unreadable?: never; checksMissing: readonly string[]; actionsMissing: readonly string[]; statusesMissing?: readonly string[]|null};
interface QualityFigureDependencies extends QualityDeliveryDependencies, QualityReturnedDependencies {
  bugPredicate: typeof isBug; ciPermissions: QualityCiPermissions|null|undefined; ciBudgetReset: string|null|undefined;
}
type QualityInventoryIssue = NormalizedIssue & {github: GithubQualityMetadata & {closingPrReviews: GithubReviewRecord[]}};
type QualityMergedRecord = GithubReviewRecord & {mergedAt: string};
