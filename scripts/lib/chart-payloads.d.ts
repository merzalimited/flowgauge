// The checked exchange. Vendor-only properties remain opaque at the mount seam.
type HistogramPayloadKey = 'leadHist'|'cycleHist'|'reviewResponseHist'|'changeLeadHist';
type MCDistributionPayloadKey = 'mcHowManyChart'|'mcWhenChart';
type ScatterPayloadKey = 'leadScatter'|'cycleScatter'|'reviewResponseScatter'|'changeLeadScatter';
type ScatterPanelPayloadKey = `${ScatterPayloadKey}::${string}`;
interface HistogramRenderPayload {
  p50: number; p70: number; p85: number; p95: number;
  binSize: number; visibleMax: number; numVisibleBins: number;
  overflowLabel: string; unitSuffix: string;
}
interface MCDistributionMarker {pct?: number; val: number; color: string; label: string;}
interface MCDistributionRenderPayload {
  percentileMarkers: readonly MCDistributionMarker[];
  title: string; min: number; binSize: number; numBins: number; safeSide: 'left'|'right';
}
interface ScatterBand {p: number; val: number; color: string; dash: number[]; beyond?: boolean;}
interface ScatterOverlay {aggregate: boolean; bands: ScatterBand[];}
interface CombinedScatterRenderPayload {
  overlays: ScatterOverlay[]; unit?: DurationUnit; clippedCaption: string;
  clippedCount?: undefined; capTier?: undefined;
}
interface PanelScatterRenderPayload {
  overlays: ScatterOverlay[]; unit?: DurationUnit; clippedCount: number; capTier: 'rank';
  clippedCaption?: undefined;
}
type ScatterRenderPayload = CombinedScatterRenderPayload|PanelScatterRenderPayload;
interface MCStripRenderPayload {
  buckets: ThroughputBucket[]; period: 'day'|'week'; drag: {x0: number; x1: number}|null;
}
type ChartRenderPayload = Partial<Record<HistogramPayloadKey, HistogramRenderPayload>> &
  Partial<Record<MCDistributionPayloadKey, MCDistributionRenderPayload>> &
  Partial<Record<ScatterPayloadKey, CombinedScatterRenderPayload>> &
  Partial<Record<ScatterPanelPayloadKey, PanelScatterRenderPayload>> &
  {aging?: AgingRenderPayload; mcThroughputStrip?: MCStripRenderPayload;
    usagePrCostScatter?: {overlays: ScatterOverlay[]; capTier: 'rank'; unit?: undefined; clippedCaption: ''; display: UsagePrDisplay[]};
    usagePrCycleScatter?: {medians: {hours: number; cost: number}|null; display: UsagePrDisplay[]}};
// A pull request plot mark's display centre, in pixels from its canvas.
interface UsagePrDisplay {x: number; y: number;}
interface MountDataset<T = unknown> {type?: string; data: T[]; [key: string]: unknown;}
interface MountOptions {
  animation?: unknown;
  layout?: {padding?: unknown};
  scales?: Record<string, {ticks?: {maxRotation?: number; [key: string]: unknown}; [key: string]: unknown}>;
  [key: string]: unknown;
}
interface MountPlugin<T = unknown> {
  id: string;
  afterLayout?(chart: MountedChart<T>): void;
  afterUpdate?(chart: MountedChart<T>): void;
  beforeDatasetsDraw?(chart: MountedChart<T>): void;
  afterDatasetsDraw?(chart: MountedChart<T>): void;
  afterDraw?(chart: MountedChart<T>): void;
  resize?(chart: MountedChart<T>): void;
  [key: string]: unknown;
}
interface MountConfiguration<T = unknown> {
  type?: string;
  data: {datasets: MountDataset<T>[]; labels?: unknown[]};
  options?: MountOptions;
  plugins?: MountPlugin<T>[];
}
interface ChartScale {
  max: number;
  getValueForPixel(pixel: number): number;
  getPixelForValue(value: number): number;
}
interface ChartCanvas extends HTMLCanvasElement {
  __mcConfFill?: {left: number; right: number; fill: CanvasGradient; stops: string[]};
  __mcMarkers?: {pct?: number; color: string; label: string}[];
  __mcZones?: {word: string; pct: number|null|undefined; left: number; right: number; color: string}[];
}
interface MountedChart<T = unknown> {
  canvas: ChartCanvas;
  config: {type?: string};
  data: {datasets: MountDataset<T>[]; labels?: unknown[]};
  options: MountOptions;
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  currentDevicePixelRatio: number;
  chartArea: {left: number; right: number; top: number; bottom: number};
  scales: {x: ChartScale; y: ChartScale};
  getDatasetMeta(index: number): {hidden?: boolean|null; data: {x: number; y: number; options: {radius?: number}}[]};
  isDatasetVisible(index: number): boolean;
  setDatasetVisibility(index: number, visible: boolean): void;
  stop(): void;
  reset(): void;
  resize(): void;
  update(mode?: string): void;
  draw(): void;
  destroy(): void;
}
declare const Chart: {
  new<T>(canvas: HTMLCanvasElement, config: MountConfiguration<T>): MountedChart<T>;
  getChart(canvas: HTMLCanvasElement): MountedChart|undefined;
  defaults: {
    color: string; font: {family: string; size: number}; borderColor: string;
    transitions: Record<string, {animation: {duration: number; easing: string; delay(ctx: ChartAnimationContext): number}}>;
  };
};
interface ChartAnimationContext {chart: MountedChart; dataIndex?: number; datasetIndex?: number;}
interface ChartRuntime {built: boolean; observer: IntersectionObserver|null; idleRebuild: (() => void)|null;}
interface ChartEmptyMessage {lead?: string; rest: string;}
interface ScatterPoint {x: number|Date; y: number; row?: NormalizedIssue; key?: string; _rawY?: number; _clipped?: boolean; count?: number; items?: ScatterPoint[];}
interface ScatterGroup {key: string; label: string; color: string; fill: string; shape?: string; points: ScatterPoint[];}
interface ScatterNouns {one: string; many: string;}
interface ScatterRenderOptions {
  emptyMsg: ChartEmptyMessage; yTitle: string; tooltipSuffix: string; clickContext?: string;
  idPrefix: string; ariaLabel: string; unit?: DurationUnit; ceiling?: number; xTitle?: string; nouns?: ScatterNouns;
}
interface HistogramRenderOptions {
  emptyMsg: ChartEmptyMessage; unit?: DurationUnit; binRange?: HistogramBinRange;
  takeawayId?: string; takeawayDescription?: string; ariaLabel?: string; xTitle: string;
  countTitle?: string; countLabel?: string;
}
