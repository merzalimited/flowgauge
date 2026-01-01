import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { buildAllCharts, sharedPageDescribe, INDEX_HTML } from './_helpers';

// Guards the aging chart x-axis label truncation fix.
//
// Two-part fix:
//   1. truncStageName budget widened for ≤5 columns (16→20): "Ready for Release"
//      (17 chars) now fits on the demo board's 4–5 column chart without clipping.
//   2. A canvas mousemove listener sets canvas.title to the full stage name when
//      the pointer is in the x-axis label area below a truncated column — native
//      browser tooltip that reveals any name that still clips (≥6 cols / very long
//      names). Cleared on mouseleave and when the pointer moves back into the plot.
//
// Mutation-proof (each mutation fails ≥1 assertion):
//   • revert budget 20→16  → truncStageName("Ready for Release", 5) clips to
//     "Ready for Relea…" → pure-function test fails;
//   • remove addEventListener → canvas._agingAxisTip undefined → handler-
//     presence assertion fails;
//   • remove canvas.title = col.name in the handler → title stays '' for a
//     patched-long column → the truncated-column path assertion fails;
//   • keep canvas.title always set (drop the truncated!==name guard) → a non-
//     truncated column sets title → the non-truncated assertion fails.

const ROOT = path.resolve(__dirname, '..');
const DEMO_ORIGIN = 'http://flow-demo.test';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
};

async function serveRepoOverHttp(page: Page) {
  await page.route(`${DEMO_ORIGIN}/**`, async route => {
    const url = new URL(route.request().url());
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.fulfill({
      status: 200,
      contentType: MIME[path.extname(file)] ?? 'application/octet-stream',
      body: fs.readFileSync(file),
    });
  });
}

test.describe('Aging chart x-axis label truncation', () => {

  // ── Part 1: pure function ────────────────────────────────────────────────
  // truncStageName is a global function (function declaration in <script>),
  // callable directly from page.evaluate. We test the budget table in isolation
  // — no CSV load, no chart build.

  test('truncStageName: budget is 20 at ≤5 cols; "Ready for Release" fits; longer names and higher col-counts still clip', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const r = await page.evaluate(() => ({
      // The fix: 17 chars fits the new budget of 20 at 4 and 5 cols
      at5: truncStageName('Ready for Release', 5),
      at4: truncStageName('Ready for Release', 4),
      // ≤3 cols: budget 24 — still fits (unchanged)
      at3: truncStageName('Ready for Release', 3),
      // ≥6 cols: budget drops to 12 — clips (unchanged)
      at6: truncStageName('Ready for Release', 6),
      // Very long name at ≤5 cols: budget 20 still clips it
      at5long: truncStageName('A Very Long Stage Name Here', 5),
      // Exactly at budget (20 chars): fits — no ellipsis
      at5exact: truncStageName('A name of exactly 20', 5),
    }));

    // Budget widened: "Ready for Release" (17 chars) now fits at ≤5 cols
    expect(r.at5, 'at 5 cols: full name, no ellipsis').toBe('Ready for Release');
    expect(r.at4, 'at 4 cols: full name, no ellipsis').toBe('Ready for Release');
    expect(r.at3, 'at 3 cols: full name, no ellipsis').toBe('Ready for Release');

    // Names that still clip
    expect(r.at6, 'at 6 cols (budget 12): clips').toContain('…');
    expect(r.at5long, 'at 5 cols: 26-char name clips (> budget 20)').toContain('…');

    // Exactly at budget → returned unchanged, no ellipsis
    expect(r.at5exact, 'at budget boundary: no ellipsis').toBe('A name of exactly 20');
    expect(r.at5exact.endsWith('…')).toBe(false);
  });

  // ── Phone width: ticks fit their own column ───────────────────────────────
  // Painted geometry, not the tick callback: the sample board's stage names are
  // longer than a 390px column, so truncStageName text alone overprints its
  // neighbours. Oracle: column pixel bounds from getPixelForValue and the full
  // names in state._agingLayout.columns.
  test('phone width: every stage label paints inside its own column, distinct from its neighbours, with no two x-axis labels overprinting', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serveRepoOverHttp(page);
    await page.goto(`${DEMO_ORIGIN}/index.html`);
    await page.locator('#loadSampleBtn').click();
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await page.locator('.tab-strip button[data-tab="risk"]').click();
    await buildAllCharts(page);

    const r = await page.evaluate(() => {
      state.activeTab = 'risk';
      applyActiveTab();
      const chart = state.charts.aging as AgingChart & { draw(): void; width: number; height: number };
      const dpr = chart.currentDevicePixelRatio;
      const below = chart.chartArea.bottom;
      type Box = { text: string; left: number; right: number; top: number; bottom: number };
      const painted: Box[] = [];
      const proto = CanvasRenderingContext2D.prototype;
      const { fillText } = proto;
      proto.fillText = function (this: CanvasRenderingContext2D, t: string, x: number, y: number, ...rest: unknown[]) {
        const m = this.measureText(t);
        const k = this.getTransform();
        const gx = (k.a * x + k.e) / dpr;
        const gy = (k.d * y + k.f) / dpr;
        const s = k.a / dpr;
        const box = { text: t, left: gx - m.actualBoundingBoxLeft * s, right: gx + m.actualBoundingBoxRight * s, top: gy - m.actualBoundingBoxAscent * s, bottom: gy + m.actualBoundingBoxDescent * s };
        if (box.top > below) painted.push(box);
        return fillText.call(this, t, x, y, ...rest as [number]);
      };
      try { chart.draw(); } finally { proto.fillText = fillText; }
      const cols = state._agingLayout!.columns as { name: string; count: number }[];
      const x = (i: number) => chart.scales.x.getPixelForValue(i);
      return {
        painted,
        canvas: { width: chart.width, height: chart.height },
        bounds: cols.map((_, i) => ({ left: x(i - 0.5), right: x(i + 0.5), centre: x(i) })),
        cols,
      };
    });

    expect(r.cols.length, 'premise: several stage columns').toBeGreaterThan(2);
    const SLACK = 0.5;
    const GROW = 1.5;

    // Each painted line belongs to the column whose centre is nearest its own.
    const byCol: typeof r.painted[] = r.cols.map(() => []);
    for (const box of r.painted) {
      const mid = (box.left + box.right) / 2;
      let best = 0;
      r.bounds.forEach((b, i) => { if (Math.abs(b.centre - mid) < Math.abs(r.bounds[best].centre - mid)) best = i; });
      byCol[best].push(box);
    }

    const outside = r.painted.filter(b => {
      const col = r.bounds[r.bounds.findIndex((_, i) => byCol[i].includes(b))];
      return b.left < col.left - SLACK || b.right > col.right + SLACK || b.left < 0 || b.right > r.canvas.width;
    }).map(b => `${JSON.stringify(b.text)} [${b.left.toFixed(1)}, ${b.right.toFixed(1)}]`);
    expect(outside, 'every painted label line lies within its own column and the canvas').toEqual([]);

    const overlaps: string[] = [];
    r.painted.forEach((a, i) => r.painted.slice(i + 1).forEach(b => {
      if (a.left - GROW < b.right + GROW && b.left - GROW < a.right + GROW && a.top - GROW < b.bottom + GROW && b.top - GROW < a.bottom + GROW) {
        overlaps.push(`${JSON.stringify(a.text)} over ${JSON.stringify(b.text)}`);
      }
    }));
    expect(overlaps, 'no two x-axis label lines overprint').toEqual([]);

    // Whitespace is dropped so the check holds whether a wrapped line keeps its break space.
    const squash = (s: string) => s.replace(/\s+/g, '');
    const names = r.cols.map((c, i) => {
      const lines = byCol[i].slice().sort((p, q) => p.top - q.top).map(b => b.text);
      expect(lines.filter(t => t === `(${c.count})`), `column "${c.name}" paints its (count) line`).toHaveLength(1);
      const name = squash(lines.filter(t => t !== `(${c.count})`).join('')).replace(/…$/, '');
      expect(squash(c.name).startsWith(name), `column "${c.name}" paints the start of its own name, got "${name}"`).toBe(true);
      return name;
    });
    expect(new Set(names).size, `every column's painted name is distinct: ${JSON.stringify(names)}`).toBe(names.length);
  });

  // ── Parts 2 & 3: integration + handler, sharing ONE demo-board load ────────
  // Both parts load the demo board via its proper HTTP path (so
  // pendingStatusOverrides seed Code Review + Ready for Release as wait
  // stages) — that seed is set once at load and never re-touched by either
  // part, so it's safe to share. Part 2's only mutation (patching
  // layout.cols[0].name) is self-restored before it returns; Part 3's
  // state.filtered = [] mutation runs LAST (declaration order == execution
  // order in serial mode), so no later assertion reads filtered data.
  sharedPageDescribe('demo board — shared load', async (page) => {
    await serveRepoOverHttp(page);
    await page.goto(`${DEMO_ORIGIN}/index.html`);
    await page.locator('#loadSampleBtn').click();
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    // Risk tab + chart build hoisted here (was repeated in both tests below):
    // Part 2 patches column names only after the chart already exists, and
    // Part 3's precondition just needs a populated chart + wired handler —
    // neither depends on a fresh build happening inside its own test body,
    // and chart built-flags persist per dataset under serial ordering.
    await page.locator('.tab-strip button[data-tab="risk"]').click();
    await buildAllCharts(page);
  }, (getPage) => {
    test('demo board: "Ready for Release" tick label is unclipped; canvas has a mousemove handler that titles truncated labels and clears non-truncated ones', async () => {
      const page = getPage();
      const r = await page.evaluate(() => {
        state.activeTab = 'risk';
        applyActiveTab();

        const canvas = document.getElementById('agingChart') as HTMLCanvasElement & {
          _agingAxisTip?: (e: any) => void;
          _agingAxisLeave?: () => void;
        };
        const chart = state.charts.aging as (AgingChart & { options: Pick<AgingChartConfiguration['options'], 'scales'> }) | undefined;
        if (!chart) return { built: false, reason: 'chart not built' };

        const layout = state._agingLayout!;
        const cb = chart.options.scales.x.ticks!.callback!;

        // Tick labels: two-line array [name, '(N)'] per column. `as unknown as AgingTickScale`: the live
        // x axis carries the tick-scale fields that AgingScale leaves out.
        const desktopTicks = layout.columns.map((_: any, i: number) => cb.call(chart.scales.x as unknown as AgingTickScale, i));
        const desktopExpected = layout.columns.map((c: any) => [truncStageName(c.name, layout.columns.length), `(${c.count})`]);
        const tickFirstLines: string[] = layout.columns.map((_: any, i: number) => {
          const label = cb.call(chart.scales.x as unknown as AgingTickScale, i);
          return Array.isArray(label) ? label[0] : String(label);
        });

        // ── Handler tests ──────────────────────────────────────────────────
        const handler = canvas._agingAxisTip;
        if (!handler) return { built: true, tickFirstLines, desktopTicks, desktopExpected, hasHandler: false };

        const ca = chart.chartArea;
        const rect = canvas.getBoundingClientRect();
        const nCols = layout.columns.length;

        // Pick any column whose name fits the budget (non-truncated). The demo
        // board at 4–5 cols has budget 20; all staged names (≤17 chars) are safe.
        const nonTruncIdx = layout.columns.findIndex(
          (c: any) => truncStageName(c.name, nCols) === c.name,
        );

        // Temporarily patch the first column's name in the handler's closed-over
        // layout.cols array (same reference via state._agingLayout.cols) to a
        // name that exceeds the budget — this exercises the truncation path
        // without requiring a special fixture.
        const rawCols = layout.cols as Array<{ name: string }>;
        const patchIdx = 0;
        const patchedName = 'Selected for Extended Review Cycle';   // 34 chars > budget 20
        const origName = rawCols[patchIdx].name;
        rawCols[patchIdx].name = patchedName;

        const patchedColPx = chart.scales.x.getPixelForValue(patchIdx);
        handler({ clientX: rect.left + patchedColPx, clientY: rect.top + ca.bottom + 15 });
        const titleForTruncated = canvas.title;

        rawCols[patchIdx].name = origName;                          // restore immediately

        // Non-truncated column: title should clear
        let titleForNonTruncated = '';
        if (nonTruncIdx !== -1) {
          const nonTruncPx = chart.scales.x.getPixelForValue(nonTruncIdx);
          handler({ clientX: rect.left + nonTruncPx, clientY: rect.top + ca.bottom + 15 });
          titleForNonTruncated = canvas.title;
        }

        // Above the axis area (inside the chart plot): title should clear
        handler({ clientX: rect.left + patchedColPx, clientY: rect.top + ca.bottom - 10 });
        const titleAboveAxis = canvas.title;

        // Far below the axis area: title should clear
        handler({ clientX: rect.left + patchedColPx, clientY: rect.top + ca.bottom + 50 });
        const titleFarBelow = canvas.title;

        return {
          built: true,
          tickFirstLines,
          desktopTicks,
          desktopExpected,
          hasHandler: true,
          patchedName,
          titleForTruncated,
          titleForNonTruncated,
          nonTruncIdx,
          titleAboveAxis,
          titleFarBelow,
        };
      });

      expect(r.built, 'aging chart was built').toBe(true);

      // "Ready for Release" must appear in full — the main bug fix
      const rrLabel = r.tickFirstLines!.find((n: string) => n.includes('Ready for Release'));
      expect(rrLabel, '"Ready for Release" column exists in the aging chart').toBeTruthy();
      expect(rrLabel, '"Ready for Release" shows in full — no ellipsis').toBe('Ready for Release');

      // Desktop: every tick that fits stays exactly [truncStageName(name, n), '(count)']
      expect(r.desktopTicks, 'desktop ticks are the truncated name over the count, per column').toEqual(r.desktopExpected);

      // Handler registered
      expect(r.hasHandler, 'canvas._agingAxisTip is wired').toBe(true);

      // Truncation path: patched long name → canvas.title = full name
      expect(r.titleForTruncated, 'truncated label → title = full name').toBe(r.patchedName);

      // Non-truncation path: normal name → canvas.title cleared
      if (r.nonTruncIdx !== -1) {
        expect(r.titleForNonTruncated, 'non-truncated label → title cleared').toBe('');
      }

      // Out-of-axis-area paths → title cleared
      expect(r.titleAboveAxis, 'above axis area → title cleared').toBe('');
      expect(r.titleFarBelow, 'far below axis area → title cleared').toBe('');
    });

    // ── Part 3: empty-state hygiene ────────────────────────────────────────
    // When the cohort drops to zero WIP the chart empties via an early return. A
    // native title set by a prior hover, and the x-axis tooltip handler (whose
    // closure holds the prior render's layout), must be scrubbed there — same
    // stale-state hygiene as the aria/footnote/_agingLayout reset in that branch.
    // Otherwise a lingering stage-name tooltip floats over the "no WIP" message.
    //
    // The band key and the List items button are hidden there too: the phone-width list of band
    // values and the list of items have nothing to key or list.
    //
    // Mutation-proof: drop `ctx.title = ''` → the stale title survives the empty
    // render; drop the handler detach → canvas._agingAxisTip stays a function; drop the
    // key's or the button's empty-path hide → it stays visible.
    test('emptying the cohort scrubs the lingering x-axis title, detaches the tooltip handler, and hides the band key and the List items button', async () => {
      const page = getPage();
      const r = await page.evaluate(() => {
        state.activeTab = 'risk';
        applyActiveTab();
        const canvas = document.getElementById('agingChart') as HTMLCanvasElement & {
          _agingAxisTip?: ((e: any) => void) | null;
        };

        // Precondition: populated chart wired a handler. Simulate a prior hover
        // having left a native title behind.
        const hadHandlerBefore = typeof canvas._agingAxisTip === 'function';
        const listBtnHiddenBefore = document.getElementById('agingListBtn')?.hidden ?? null;
        canvas.title = 'Ready for Release';

        // Force the empty branch: no WIP rows left in the filtered set, re-render.
        state.filtered = [];
        (window as any).renderAgingChart();

        return {
          hadHandlerBefore,
          listBtnHiddenBefore,
          layoutAfter: state._agingLayout,
          titleAfter: canvas.title,
          handlerAfter: canvas._agingAxisTip ?? null,
          keyHiddenAfter: document.getElementById('agingBandKey')?.hidden ?? null,
          listBtnHiddenAfter: document.getElementById('agingListBtn')?.hidden ?? null,
        };
      });

      expect(r.hadHandlerBefore, 'populated chart wired the tooltip handler').toBe(true);
      expect(r.layoutAfter, 'empty branch nulled the layout hook (sanity)').toBeNull();
      expect(r.titleAfter, 'lingering native title scrubbed on empty').toBe('');
      expect(r.handlerAfter, 'tooltip handler detached on empty').toBeNull();
      expect(r.keyHiddenAfter, 'band key hidden on empty').toBe(true);
      expect(r.listBtnHiddenBefore, 'List items button shown while the chart is populated').toBe(false);
      expect(r.listBtnHiddenAfter, 'List items button hidden on empty').toBe(true);
    });

  });

});
