import { test, expect } from '@playwright/test';
import { buildAllCharts, disableTransitions, figure, goLight, INDEX_HTML, loadDashboard, SHOWCASE_CSV } from './_helpers';

test.describe('--accent-rgb token', () => {
  test('Balanced Slate separates control and data colours in both modes', async ({ page }) => {
    // The test needs a board with enough bugs to plot both the Opened and Closed series.
    await loadDashboard(page, SHOWCASE_CSV);
    await disableTransitions(page);
    const day = page.locator('[data-period="day"]');
    const week = page.locator('[data-period="week"]');
    const channels = (hex: string) => [...Buffer.from(hex.slice(1), 'hex')];
    const rgb = (hex: string) => `rgb(${channels(hex).join(', ')})`;
    const palettes = {
      dark: {
        canvas: '#0e1116', card: '#161b22', border: '#2a3340', track: '#1c232d', text: '#e6edf3',
        secondary: '#9aa7b8', muted: '#7f8c9d', control: '#60a5fa', selected: '#93c5fd',
        opened: '#ef6f5a', closed: '#2fb8a6', active: '#9b87f5', blue: '#5b9cf6', warningText: '#e5b85b',
      },
      light: {
        canvas: '#f5f6f8', card: '#ffffff', border: '#d2d6de', track: '#f1f3f6', text: '#1b1f24',
        secondary: '#4c5563', muted: '#646e7c', control: '#2563eb', selected: '#1d4ed8',
        opened: '#d94e3b', closed: '#0f8a77', active: '#6d4de6', blue: '#2563eb', warningText: '#8a5d00',
      },
    };
    for (const [mode, p] of Object.entries(palettes)) {
      if (mode === 'light') {
        await goLight(page);
        await page.keyboard.press('Escape');
      }
      await day.click();
      await page.mouse.move(0, 0);
      await day.press('Tab');
      await expect(week).toBeFocused();
      const paint = await page.evaluate(() => {
        const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        const root = style('html');
        return {
          canvas: style('body').backgroundColor, image: style('body').backgroundImage,
          card: style('#throughputCard').backgroundColor, border: style('#throughputCard').borderTopColor,
          track: style('[aria-label="Throughput period"]').backgroundColor,
          text: style('#throughputCard .card-title').color, secondary: style('#throughputSubtitle').color,
          muted: root.getPropertyValue('--text-faint').trim(), warningText: root.getPropertyValue('--warn').trim(),
          control: style('#headerUploadBtn').backgroundColor, channels: root.getPropertyValue('--accent-rgb').trim(),
          tab: style('#tabStrip .active').color, underline: style('#tabStrip .active').boxShadow,
          focus: style('[data-period="week"]').outline,
        };
      });
      expect.soft(paint, mode).toEqual({
        canvas: rgb(p.canvas), image: 'none', card: rgb(p.card), border: rgb(p.border), track: rgb(p.track),
        text: rgb(p.text), secondary: rgb(p.secondary), muted: p.muted, warningText: p.warningText,
        control: rgb(p.control), channels: channels(p.control).join(' '),
        tab: rgb(p.text), underline: `${rgb(p.control)} 0px -2px 0px 0px inset`,
        focus: `${rgb(p.control)} solid 2px`,
      });

      await buildAllCharts(page);
      const series = await page.evaluate(() => {
        const bar = (id: string, index: number) => {
          const chart = Chart.getChart(document.querySelector<HTMLCanvasElement>(id)!)!;
          const dataset = chart.data.datasets[index];
          // Sample a populated interior day, away from either partial endpoint.
          const filled = dataset.data.findIndex((point, i) => i > 0 && i < dataset.data.length - 1 && (point as { y: number }).y > 0);
          const { backgroundColor, borderColor } = chart.getDatasetMeta(index).data[filled].options as
            { backgroundColor: string; borderColor: string };
          return [dataset.label, backgroundColor, borderColor];
        };
        return {
          throughput: bar('#throughputChart', 0), opened: bar('#bugChart', 0), closed: bar('#bugChart', 1),
          legend: Array.from(document.querySelectorAll('.flow-bar-swatch'), el => getComputedStyle(el).backgroundColor),
          active: getComputedStyle(document.querySelectorAll('.quality-legend-swatch')[1]).backgroundColor,
        };
      });
      expect.soft(series, mode).toEqual({
        throughput: ['Completed', `rgba(${channels(p.blue).join(', ')}, 0.75)`, p.blue],
        opened: ['Opened', p.opened, p.opened], closed: ['Closed', p.closed, p.closed],
        legend: [rgb(p.opened), rgb(p.closed)], active: rgb(p.active),
      });
      for (const [selected, other] of [[day, week], [week, day]]) {
        if (selected === week) await week.click();
        await page.mouse.move(0, 0);
        await expect(selected).toHaveAttribute('aria-pressed', 'true');
        const segment = await selected.evaluate(el => {
          const style = getComputedStyle(el);
          return { ink: style.color, edge: style.boxShadow, wash: style.backgroundColor.match(/[\d.]+/g)!.map(Number) };
        });
        const rest = await other.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color]);
        expect.soft({ ...segment, rest }, mode).toEqual({
          ink: rgb(p.selected), edge: expect.stringContaining('inset'),
          wash: [...channels(p.control), expect.any(Number)], rest: ['rgba(0, 0, 0, 0)', rgb(p.secondary)],
        });
        if (segment.wash.length === 4) {
          expect(segment.wash[3]).toBeGreaterThan(0);
          expect(segment.wash[3]).toBeLessThan(0.5);
        }
      }
    }
  });

  test('brand chrome resolves through the token; data-mirror sites stay independent', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await disableTransitions(page);
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([''], 'board.csv'));
      document.dispatchEvent(new DragEvent('dragover', { dataTransfer }));
    });
    await expect(page.locator('.empty-state-chart .g-bar')).toBeVisible();

    const snap = () => page.evaluate(() => {
      const bar = document.querySelector('.empty-state-chart .g-bar') as Element;
      // .bd-legend-chip is the OTHER data-mirror site (bordered with --accent-4); it
      // renders only under a label breakdown, so probe its plain-class CSS rule via a
      // throwaway element. It's the site most tempting to wrongly tokenize — it LOOKS
      // like chrome — so its scope guard matters most.
      const chip = document.createElement('div');
      chip.className = 'bd-legend-chip';
      document.body.appendChild(chip);
      const chipBg = getComputedStyle(chip).backgroundColor;
      chip.remove();
      return {
        dropTint: getComputedStyle(document.getElementById('emptyState')!).backgroundColor,
        ghostBar: getComputedStyle(bar).fill,
        chipBg,
        accent4: getComputedStyle(document.documentElement).getPropertyValue('--accent-4').trim(),
      };
    });

    const before = await snap();
    expect(before.dropTint).toBe('rgba(96, 165, 250, 0.05)');
    expect(before.ghostBar).toMatch(figure('91, 156, 246'));
    expect(before.chipBg).toMatch(figure('91, 156, 246'));

    // Re-point ONLY the brand-accent token (inline on :root wins over the stylesheet).
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--accent-rgb', '255 0 0'));

    const after = await snap();
    expect(after.dropTint).toBe('rgba(255, 0, 0, 0.05)');
    expect(after.ghostBar).toBe(before.ghostBar);
    expect(after.ghostBar).toMatch(figure('91, 156, 246'));
    expect(after.chipBg).toBe(before.chipBg);
    expect(after.chipBg).toMatch(figure('91, 156, 246'));
    expect(after.accent4).toBe('#5b9cf6');
  });
});
