import { expect, type Page } from '@playwright/test';

// Shared scatter drivers for the fast-delivery specs (cycle-fast-units.spec.ts,
// lead-fast-units.spec.ts): each scatter's own click path, the hours-mode axis oracle, and
// the overlay draw observer.

// Hours mode caps the scatter at one day. An 8-tick axis over 24h wants 3h per tick, which
// rounds up the 1-2-5 ladder to 5h; the top tick is the one-day ceiling itself.
export const CEILING_HOURS = 24;
const CAPPED_STEP = [1, 2, 5, 10].find(s => s >= CEILING_HOURS / 8)!;
export const cappedHourTicks = [
  ...Array.from({ length: Math.ceil(CEILING_HOURS / CAPPED_STEP) }, (_, i) => `${(i * CAPPED_STEP).toFixed(1)}h`),
  `${CEILING_HOURS.toFixed(1)}h`,
];

// A built scatter as these drivers reach it: the page's own click handler, and the Chart.js
// members the mount seam leaves undeclared.
type ScatterChart = MountedChart<ScatterPoint> & { options: { onClick: ReturnType<typeof makeScatterPointClick> } };
type DrawnScatterChart = MountedChart & {
  notifyPlugins?: (hook: string, ...rest: unknown[]) => unknown;
  draw(): void;
  options: { layout?: { padding?: { right?: number } } };
};

// Drive a scatter's own click path on a single-item point: the named key, else the first one.
export async function openScatterItem(page: Page, chartName: string, key?: string): Promise<string> {
  const hit = await page.evaluate(({ chartName, key }) => {
    const chart = state.charts[chartName] as ScatterChart;
    for (let di = 0; di < chart.data.datasets.length; di++) {
      const idx = chart.data.datasets[di].data.findIndex((pt: any) => pt.row && (key == null || pt.row.key === key) && (pt.count || 1) === 1);
      if (idx >= 0) {
        chart.options.onClick({}, [{ datasetIndex: di, index: idx }], chart);
        return chart.data.datasets[di].data[idx].row!.key as string;
      }
    }
    return null;
  }, { chartName, key });
  expect(hit, `no single-item ${chartName} point${key ? ` for ${key}` : ''}`).not.toBeNull();
  await expect(page.locator('#detailPanel.open .detail-panel-key')).toHaveText(hit!);
  return hit!;
}

// Drive a scatter's own click path on the multi-item dot holding `key` (else the first one); returns its members.
export async function openScatterCluster(page: Page, chartName: string, key?: string): Promise<string[]> {
  const keys = await page.evaluate(({ chartName, key }) => {
    const chart = state.charts[chartName] as ScatterChart;
    for (let di = 0; di < chart.data.datasets.length; di++) {
      const idx = chart.data.datasets[di].data.findIndex((pt: any) => (pt.count || 1) > 1 && (key == null || pt.items.some((it: any) => it.key === key)));
      if (idx >= 0) {
        chart.options.onClick({}, [{ datasetIndex: di, index: idx }], chart);
        return chart.data.datasets[di].data[idx].items!.map((it: any) => it.key as string);
      }
    }
    return null;
  }, { chartName, key });
  expect(keys, `no multi-item ${chartName} dot${key ? ` holding ${key}` : ''}`).not.toBeNull();
  await expect(page.locator('#detailPanel.open .blocked-item')).toHaveCount(keys!.length);
  return keys!;
}

export async function clusterBadges(page: Page): Promise<Record<string, string>> {
  return page.locator('#detailPanel.open .blocked-item').evaluateAll(rows => Object.fromEntries(rows.map(r =>
    [r.querySelector('.blocked-item-key')!.textContent, r.querySelector('.blocked-item-age')!.textContent])));
}

export type ScatterLine = { color: string; dash: number[]; x1: number; y1: number; x2: number; y2: number };
export type ScatterDraw = {
  name: string; texts: string[]; lines: ScatterLine[]; left: number; right: number;
  bandColors: string[]; overlayKeys: string[]; gutter: number; labelsGutter: number;
};

// Every canvas of the named scatter (combined, or each split panel), force-redrawn under canvas 2D spies:
// the text each fillText drew, and each single-segment line stroked while Chart.js runs the
// afterDatasetsDraw overlay hook, where the percentile bands are painted. Alongside, its reserved
// right gutter and, as an independent oracle, the gutter its drawn percentile labels need, measured
// on a fresh canvas in the label font: an 8px gap, the widest label rounded up to a whole pixel,
// and a 4px pad.
export async function drawScatters(page: Page, chartName: string): Promise<ScatterDraw[]> {
  return page.evaluate((chartName) => {
    const proto = CanvasRenderingContext2D.prototype;
    const { fillText, beginPath, moveTo, lineTo, stroke } = proto;
    let texts: string[] = [];
    let lines: ScatterLine[] = [];
    let path: number[][] = [];
    let overlayHook = false;
    proto.fillText = function (this: CanvasRenderingContext2D, text: string, ...rest: [number, number]) {
      texts.push(text);
      return fillText.call(this, text, ...rest);
    };
    proto.beginPath = function (this: CanvasRenderingContext2D) {
      path = [];
      return beginPath.call(this);
    };
    proto.moveTo = function (this: CanvasRenderingContext2D, x: number, y: number) {
      path.push([x, y]);
      return moveTo.call(this, x, y);
    };
    proto.lineTo = function (this: CanvasRenderingContext2D, x: number, y: number) {
      path.push([x, y]);
      return lineTo.call(this, x, y);
    };
    proto.stroke = function (this: CanvasRenderingContext2D, ...args: [path?: Path2D]) {
      if (overlayHook && path.length === 2) {
        const [[x1, y1], [x2, y2]] = path;
        lines.push({ color: String(this.strokeStyle), dash: this.getLineDash(), x1, y1, x2, y2 });
      }
      return (stroke as (this: CanvasRenderingContext2D, path?: Path2D) => void).apply(this, args);
    };
    const measure = document.createElement('canvas').getContext('2d')!;
    measure.font = "600 11px 'JetBrains Mono', monospace";
    const asStrokeStyle = (c: string) => { measure.strokeStyle = c; return String(measure.strokeStyle); };
    try {
      return Object.keys(state.charts).filter(k => k === chartName || k.startsWith(`${chartName}::`)).map(name => {
        const chart = state.charts[name] as DrawnScatterChart;
        const overlay = chartRenderPayload[name as ScatterPayloadKey | ScatterPanelPayloadKey]!.overlays[0];
        const notify = chart.notifyPlugins!;
        chart.notifyPlugins = function (hook: string, ...rest: unknown[]) {
          overlayHook = hook === 'afterDatasetsDraw';
          try { return notify.call(this, hook, ...rest); } finally { overlayHook = false; }
        };
        texts = []; lines = [];
        try { chart.draw(); } finally { delete chart.notifyPlugins; }
        const labelWidths = texts.filter(t => /^\d+th\b/.test(t)).map(t => measure.measureText(t).width);
        return {
          name, texts, lines,
          left: chart.chartArea.left,
          right: chart.chartArea.right,
          bandColors: overlay.bands.map((b: any) => asStrokeStyle(b.color)),
          overlayKeys: Object.keys(overlay),
          gutter: chart.options.layout?.padding?.right ?? 0,
          labelsGutter: 8 + Math.ceil(Math.max(...labelWidths)) + 4,
        };
      });
    } finally {
      Object.assign(proto, { fillText, beginPath, moveTo, lineTo, stroke });
    }
  }, chartName);
}

// Percentiles covered by the drawn labels, in paint order. A label names one percentile ("85th · 5.3d",
// "85th · 9.0d ↑", "85th") or, where lines merge, a span: "50–70th" above its value range row ("3–5h"),
// wrapped on a rank-only gutter as "50–" then "70th". A rank label naming a percentile outside 50, 70, 85,
// 95, a span whose low end is not below its high end, a merged span whose next row is rank-like rather
// than a value range, or any other text that starts like a rank label throws, naming the text.
export function labelledPercentiles(texts: string[]): number[] {
  const fixed = [50, 70, 85, 95];
  const rankLabel = /^(\d+)(?:th(?: · (?:<0\.1|\d+\.\d)[dh](?: ↑)?)?|–(\d+)th|(–))$/;
  const covered: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    if (!/^\d+(th\b|–)/.test(t)) continue;
    const m = rankLabel.exec(t);
    if (!m) throw new Error(`unrecognised percentile label "${t}"`);
    const [, lo, merged, wrapped] = m;
    let hi = merged ?? lo;
    if (merged) {
      // The merged span's value range row ("3–5h") follows it: no rank word, no dangling dash.
      const row = texts[i + 1];
      if (row === undefined || /th\b|–$/.test(row)) {
        throw new Error(`percentile label "${t}" is followed by ${row === undefined ? 'nothing' : `"${row}"`}, not its value row`);
      }
      i++;
    }
    if (wrapped) {
      const next = /^(\d+)th$/.exec(texts[i + 1] ?? '');
      if (!next) throw new Error(`percentile label "${t}" is not followed by its "NNth" row`);
      hi = next[1];
      i++;
    }
    const [a, b] = [Number(lo), Number(hi)];
    if (!fixed.includes(a) || !fixed.includes(b) || ((merged || wrapped) && a >= b)) {
      throw new Error(`percentile label "${t}${wrapped ? ` ${hi}th` : ''}" names an invalid percentile or span`);
    }
    covered.push(...fixed.filter(p => p >= a && p <= b));
  }
  return covered;
}

// The percentile bands are the only line an overlay strokes: four dashed rules spanning the plot,
// one per band colour, with no trend line, trend key or trend data, and a gutter sized to the
// drawn percentile labels alone.
export function expectBandsOnly(d: ScatterDraw) {
  expect(d.overlayKeys.filter(k => /trend/i.test(k)), `${d.name}: overlay keys`).toEqual([]);
  expect(d.texts.filter(t => /\btrend\b/i.test(t)), `${d.name}: drawn text`).toEqual([]);
  expect(labelledPercentiles(d.texts), `${d.name}: percentile labels`).toEqual([50, 70, 85, 95]);
  expect(d.lines, `${d.name}: overlay lines`).toHaveLength(4);
  for (const l of d.lines) {
    expect(l.dash, `${d.name}: band dash`).toEqual([4, 4]);
    expect([l.x1, l.x2], `${d.name}: band spans the plot`).toEqual([d.left, d.right]);
    expect(l.y2, `${d.name}: band is level`).toBe(l.y1);
  }
  expect(d.lines.map(l => l.color).sort(), `${d.name}: band colours`).toEqual([...d.bandColors].sort());
  expect(d.gutter, `${d.name}: gutter is the percentile labels' alone`).toBe(d.labelsGutter);
}
