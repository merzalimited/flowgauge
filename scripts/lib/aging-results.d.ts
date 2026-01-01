// Checked aging results; only unchanged geometry, browser effects and vendor shapes are declared.
type AgingReferenceBands =
  {p50: number; p85: number; p95: number; unit: DurationUnit; unavailableReason: null} |
  {p50: null; p85: null; p95: null; unit: 'days'; unavailableReason: Exclude<CycleUnavailableReason, null>};
interface AgingBeyondSleSignal {
  fires: true;
  watch: number;
  act: number;
  p85: number;
  p95: number;
  unit: DurationUnit;
  wipCount: number;
  oldest: number;
  oldestEstimated: boolean;
  estimatedCount: number;
  parkedCount: number;
  atRiskAges: number[];
}
type AgingBeyondSlePresentation = Omit<AgingBeyondSleSignal, 'unit'|'atRiskAges'> &
  {unit?: DurationUnit; atRiskAges?: number[]};
type AgingItem = ReturnType<typeof agingWipItemsWithResolver>[number] &
  {reason?: string; unplacedKind?: 'unmapped'|'desync'};
interface AgingColumn {
  kind: 'stage'|'unplaced';
  name: string;
  items: AgingItem[];
}
interface AgingColumns {
  cols: AgingColumn[];
  unplacedCount: number;
  desyncCount: number;
  hiddenEmptyCount: number;
  groupedEmptyCount: number;
  hasNumericIdCols: boolean;
  zeroStageMode: boolean;
  unmappedNames: string[];
  unmappedMore: boolean;
}
interface AgingSwarmPoint {
  x: number;
  y: number;
  key: string;
  row: NormalizedIssue;
  estimated: boolean;
  includesLive: boolean;
  status: string;
  reason: string|null;
  colName: string;
}
interface AgingPoint extends AgingSwarmPoint {
  _rawY: number;
  _clipped: boolean;
}
interface AgingLayoutState extends Pick<AgingColumns, 'cols'|'unplacedCount'|'desyncCount'|'hiddenEmptyCount'|'groupedEmptyCount'|'hasNumericIdCols'|'zeroStageMode'> {
  columns: {name: string; kind: AgingColumn['kind']; count: number}[];
  yTop: number;
  clamped: string[];
  hasEstimated: boolean;
}
interface AgingRenderPayload {
  p50: number|null;
  p85: number|null;
  p95: number|null;
  layout: AgingColumns;
  hasEstimated: boolean;
  unit: DurationUnit;
  keyLines?: string[];
}
interface AgingCanvas extends HTMLCanvasElement {
  _agingAxisTip?: ((event: MouseEvent) => void)|null;
  _agingAxisLeave?: (() => void)|null;
  __agingZoneFills?: string[];
}
interface AgingScale {
  max: number;
  getValueForPixel(pixel: number): number;
  getPixelForValue(value: number): number;
}
interface AgingChart extends MountedChart<AgingPoint> {
  canvas: AgingCanvas;
  options: MountOptions & {plugins: {subtitle?: {display: false; text: string[]}; [key: string]: unknown}};
  ctx: CanvasRenderingContext2D;
  chartArea: {left: number; right: number; top: number; bottom: number};
  scales: {x: AgingScale; y: AgingScale};
  data: {datasets: {data: AgingPoint[]; backgroundColor: string[]}[]};
}
interface AgingTickScale {
  maxWidth: number;
  ctx: CanvasRenderingContext2D;
  options: {ticks: {padding: number}};
}
interface AgingChartEvent {native?: {target: HTMLElement|null}|null;}
interface AgingChartElement {datasetIndex: number; index: number;}
interface AgingTooltipPoint {raw: AgingPoint;}
interface AgingAxisOptions {
  [key: string]: unknown;
  afterBuildTicks?: (axis: {ticks: {value: number}[]}) => void;
  ticks?: {
    [key: string]: unknown;
    callback?: (this: AgingTickScale, value: number) => string|string[];
  };
}
interface AgingChartConfiguration {
  type: 'scatter';
  data: {datasets: {data: AgingPoint[]; [key: string]: unknown}[]};
  options: {
    [key: string]: unknown;
    onClick: (event: AgingChartEvent, elements: AgingChartElement[], chart: AgingChart) => void;
    onHover: (event: AgingChartEvent, elements: AgingChartElement[]) => void;
    plugins: {
      legend: {display: boolean};
      tooltip: {callbacks: {
        title: (items: AgingTooltipPoint[]) => string;
        label: (item: AgingTooltipPoint) => string|string[];
      }};
    };
    scales: {x: AgingAxisOptions; y: AgingAxisOptions};
  };
  plugins: {
    id: string;
    beforeDatasetsDraw?: (chart: AgingChart) => void;
    afterDatasetsDraw?: (chart: AgingChart) => void;
    afterDraw?: (chart: AgingChart) => void;
    resize?: (chart: AgingChart) => void;
  }[];
}
