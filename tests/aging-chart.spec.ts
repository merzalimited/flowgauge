import { test, expect, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { buildChart, loadDashboard, sharedPageDescribe } from './_helpers';

test.describe('Percentile band colours', () => {
  // Demo showcase fixture: has TiS data AND WIP items spread across all four
  // band colours (green / mid-band / amber / red), making the mid-band assertion
  // non-vacuous. The anonymised fixture has no mid-band WIP items in its cohort.
  const SHOWCASE_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_demo_showcase.csv');

  // Both the dots and detail chips use percentile ink independently of the data blue.
  test.describe('aging chart 50th–85th dots use --p70 yellow-green (not To-Do blue)', () => {
    // Pin "now" so the fixed fixture deterministically has WIP items in the [p50,p85)
    // aging band. Aging = new Date() − commitment over the fixture's ABSOLUTE dates, so
    // against real time the WIP items age out of the fixed reference bands (p50≈5.9d,
    // p85≈18.9d, from completed cycle-times) and the mid band empties — a time-bomb.
    // 2026-05-20 puts 4
    // WIP dots in the mid band (neighbouring days hold 3–4, so it's a stable window). The
    // colour assertions stay date-independent, so this only fixes flakiness, not coverage.
    test.beforeEach(async ({ page }) => {
      await page.clock.install({ time: new Date('2026-05-20T12:00:00Z') });
    });

    test('mid-band (p50–p85) aging dot fill is yellow-green; old accent-4 blue is absent', async ({ page }) => {
      await loadDashboard(page, SHOWCASE_CSV);

      // Activate the Risk tab so the aging chart is built from the loaded fixture.
      await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
      await buildChart(page, 'aging');

      const out = await page.evaluate(() => {
        const chart = state.charts.aging;
        if (!chart) return { built: false as const };

        const ds = chart.data.datasets[0] as { data: AgingPoint[]; backgroundColor: string[] };
        const pts: any[] = ds.data;
        const colors: string[] = ds.backgroundColor;
        const { p50, p85 } = (state._agingBands as { p50: number | null; p85: number | null }) || {};

        // Mid-band: not estimated, y >= p50, y < p85 (i.e. below the amber threshold).
        const midBand = pts
          .map((p: any, i: number) => ({
            y: p.y,
            estimated: p.estimated,
            color: colors[i],
            isMid: !p.estimated && p50 != null && p.y >= p50 && (p85 == null || p.y < p85),
          }))
          .filter((d: any) => d.isMid);

        return {
          built: true as const,
          midBandCount: midBand.length,
          midColors: midBand.map((d: any) => d.color as string),
          allColors: colors,
          p50, p85,
          DATA_BLUE: 'rgba(91, 156, 246, 0.7)',
          MID_GREEN: 'rgba(168, 200, 120, 0.7)',
        };
      });

      expect(out.built, 'aging chart should be built on the Risk tab').toBe(true);
      if (!out.built) return;

      // Data blue must not appear in any percentile band.
      expect(
        out.allColors,
        'data blue rgba(91,156,246,0.7) must not appear in any aging dot',
      ).not.toContain(out.DATA_BLUE);

      // NON-VACUITY: the fixture must have at least one mid-band dot to test.
      expect(
        out.midBandCount,
        'no p50–p85 band dots found — fixture must have WIP items in the mid band',
      ).toBeGreaterThan(0);

      // Every mid-band dot uses the new --p70 yellow-green.
      for (const c of out.midColors) {
        expect(
          c,
          `mid-band dot should be --p70 yellow-green rgba(168,200,120,0.7), got ${c}`,
        ).toBe(out.MID_GREEN);
      }
    });

    test('clicking a mid-band aging dot: detail chip is yellow-green, not accent-4 blue', async ({ page }) => {
      await loadDashboard(page, SHOWCASE_CSV);

      await page.evaluate(() => { state.activeTab = 'risk'; applyActiveTab(); });
      await buildChart(page, 'aging');

      // Find the first mid-band dot (p50 ≤ y < p85, not estimated).
      const target = await page.evaluate(() => {
        const chart = state.charts.aging;
        if (!chart) return null;
        const ds = chart.data.datasets[0];
        const pts: any[] = ds.data;
        const { p50, p85 } = (state._agingBands as { p50: number | null; p85: number | null }) || {};
        if (p50 == null) return null;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          if (!p.estimated && p.y >= p50 && (p85 == null || p.y < p85)) {
            return { index: i, key: p.key as string };
          }
        }
        return null;
      });

      expect(
        target,
        'no mid-band aging dot found — fixture must have WIP items in the p50–p85 band',
      ).not.toBeNull();

      // Drive the click via the chart's own onClick handler (same path as a real user click).
      await page.evaluate(({ index }) => {
        const chart = state.charts.aging as AgingChart & { options: Pick<AgingChartConfiguration['options'], 'onClick'> };
        chart.options.onClick({}, [{ datasetIndex: 0, index }], chart);
      }, { index: target!.index });

      const panel = page.locator('#detailPanel.open');
      await expect(panel).toBeVisible();

      // The detail chip for the mid band uses the class "blue" (the CSS selector);
      // its VISUAL colour must now be the --p70 yellow-green family, not --accent-4.
      const chip = panel.locator('.detail-age-band.blue');
      await expect(chip).toBeVisible();

      const chipBg = await chip.evaluate((el: Element) => getComputedStyle(el).backgroundColor);
      expect(chipBg, `chip background should be p70 yellow-green, got "${chipBg}"`).not.toMatch(/91.*156.*246/);
      expect(chipBg, `chip background should be p70 yellow-green, got "${chipBg}"`).toMatch(/168.*200.*120/);

      const chipColor = await chip.evaluate((el: Element) => getComputedStyle(el).color);
      expect(chipColor, `chip text color should be --p70, not --accent-4, got "${chipColor}"`).not.toMatch(/91.*156.*246/);
    });

    // The aging chart's short help routes to the Coach guide that carries the full
    // textual band legend. When the mid-band dot fill moved off To-Do blue, that
    // durable legend had to move with it or Coach would name a colour the user no
    // longer sees on the chart.
    // Mutation-proof: revert the legend word to "blue" → the no-"blue" assertion fails.
    test('the aging chart Coach guide names the mid band by its rendered hue, not "blue"', async ({ page }) => {
      await loadDashboard(page, SHOWCASE_CSV);
      await page.locator('.tab-strip button[data-tab="risk"]').click();

      const btn = page.locator('.info-btn[aria-label="How to read the Aging Work in Progress chart"]');
      expect(await btn.getAttribute('data-tip-html')).toBeNull();
      await expect(btn).toHaveAttribute('data-coach-guide', 'aging-wip');
      await expect(btn).toHaveAttribute('data-coach-link', 'How to read Aging WIP → Coach');

      await btn.click();
      const action = page.locator('#tooltipPopover .tt-coach-link');
      await expect(action).toHaveText('How to read Aging WIP → Coach');
      await action.click();

      const guide = page.locator('.coach-guide[data-coach-guide-id="aging-wip"]');
      await expect(guide).toBeVisible();
      await expect(page.locator('#coachReadingPane')).toBeFocused();
      await expect(guide).toContainText('green below the 50th percentile');
      await expect(guide).toContainText('yellow-green from the 50th to below the 85th');
      await expect(guide).toContainText('amber at or above the 85th');
      await expect(guide).toContainText('red at or above the 95th');
      await expect(guide, 'mid-band legend word must not be the stale "blue"').not.toContainText('blue');
    });
  });
});

test.describe('Work in Progress age against the current time', () => {
  // Guards the transition WIP "live commitment-age" tick. The flow engine caps a WIP
  // item's open interval at the normalize-time `now` (flow.asOf) and refresh() never
  // re-normalizes — so a transition age would FREEZE for a page left open while the
  // calendar-age fallback ticked live (two clocks on one aging chart). getCommitmentAge
  // extends a still-open committed item's age to the LIVE `now` it's called with, by
  // adding (now − flow.asOf). Unlike the old active-age, the commitment clock ticks for
  // EVERY committed WIP item regardless of current status (no active-only gate);
  // never-committed and resolved items have no commitment age at all.
  const TRANSITIONS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

  test.describe('Transition WIP commitment-age ticks against the live now', () => {
    // VALUE-PIN: the live tick must reach the RENDERED chart,
    // not just the pure getCommitmentAge function. renderAgingChart maps each WIP row
    // through getCommitmentAge(r, now) with a live `now`, so a committed transition
    // item's plotted dot EXTENDS past the frozen engine value flow.ageDays (capped at
    // normalize-time flow.asOf). If the renderer instead read flow.ageDays directly,
    // the dot would freeze and stop ticking for a page left open.
    test('the rendered aging dot extends past the frozen flow.ageDays via the live tick (not the engine value)', async ({ page }) => {
      await loadDashboard(page, TRANSITIONS_CSV);

      await page.evaluate(() => {
        state.activeTab = 'risk';
        applyActiveTab();
      });
      await buildChart(page, 'aging');

      const r = await page.evaluate(() => {
        const DAY = 86400000;
        const wip = state.rows.find((x: any) => x.key === 'TEAM-4')!; // committed, not resolved
        const frozen = wip.flow!.ageDays; // the engine value the renderer must NOT freeze at

        // Backdate flow.asOf by a KNOWN, large offset so the live extension is
        // measurable and unmistakable: (renderNow − asOf) ≈ EXTRA days. The expected
        // bar = frozen + EXTRA is derived OUTSIDE the renderer (we set EXTRA and read
        // flow.ageDays), so this can't pass on a frozen renderer.
        const EXTRA_DAYS = 40;
        wip.flow!.asOf = Date.now() - EXTRA_DAYS * DAY;

        // Drive the real aging chart with just this committed WIP row.
        state.activeTab = 'risk';
        applyActiveTab();
        state.filtered = [wip];
        renderAgingChart();

        const pts = state.charts.aging!.data.datasets[0].data as any[];
        const p = pts.find((q: any) => q.key === 'TEAM-4');
        return { frozen, EXTRA_DAYS, plotted: p ? p.y : null, estimated: p ? p.estimated : null };
      });

      // Sanity: a real committed WIP item carries a non-trivial engine age.
      expect(r.frozen).toBeGreaterThan(1);
      // The plotted dot is the LIVE-extended age, ~EXTRA_DAYS beyond the frozen value.
      expect(r.plotted).toBeCloseTo(r.frozen! + r.EXTRA_DAYS, 1);
      // Crucially, it EXCEEDS the frozen engine value — the live extension was applied,
      // it did not freeze at flow.ageDays. (Half a day of slack well under EXTRA_DAYS.)
      expect(r.plotted).toBeGreaterThan(r.frozen! + r.EXTRA_DAYS - 0.5);
      // Not the calendar-age fallback (a commitment-aged dot is not flagged estimated).
      expect(r.estimated).toBe(false);
    });
  });
});

test.describe('Truncated column labels', () => {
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
  // The budget table is tested in scripts/lib/distribution-charts.test.mjs.
  //
  // Mutation-proof (each mutation fails ≥1 assertion):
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
      await buildChart(page, 'aging');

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
      await buildChart(page, 'aging');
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
});
