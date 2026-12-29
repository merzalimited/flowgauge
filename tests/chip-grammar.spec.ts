import { test, expect, Page } from '@playwright/test';
import { INDEX_HTML, computed, disableTransitions } from './_helpers';

// The chip grammar: every chip, pill and badge takes its shape and surface from one rule in
// src/style/03a-controls.css. Probes are injected into the storefront, so no dataset loads; every expected value
// is a token resolved at run time, never a literal.

// A token name (`--x`) or a colour expression over tokens, per painted property.
type Paint = { background: string; border: string; colour: string };

const NEUTRAL: Paint = { background: '--surface-2', border: '--border', colour: '--text' };
const SELECTION: Paint = { background: '--selection-tint', border: '--selection-ink', colour: '--selection-ink' };
const ACCENT: Paint = { background: '--accent-tint', border: 'rgb(var(--accent-rgb) / 0.3)', colour: '--accent-text' };
// A tone keyed to a colour channel: the channel at 0.1 fills, at 0.3 edges, and its ink labels.
const keyed = (channel: string, ink: string): Paint =>
  ({ background: `rgb(var(${channel}) / 0.1)`, border: `rgb(var(${channel}) / 0.3)`, colour: ink });
// The header's local and categorised badges are application state: the base chip with the good ink.
const GOOD_BADGE: Paint = { ...NEUTRAL, colour: '--good' };
// The verdict tones: Act is a --bad fill with --standard-bg ink, Watch an outline and ink in --warn, Steady the base chip dimmed.
const ACT: Paint = { background: '--bad', border: '--bad', colour: '--bg' };
const WATCH: Paint = { background: 'transparent', border: '--warn', colour: '--warn' };
const STEADY: Paint = { background: '--surface-2', border: '--border', colour: '--text-dim' };

// `member` is the chip's selector in the grammar's base rule; `target` finds the probe inside `html`.
type Chip = {
  member: string; html: string; target: string; paint: Paint;
  pseudo?: '::after'; padBlock?: string; edge?: 'dashed';
};

const CHIPS: Chip[] = [
  { member: '.local-pill', html: '<button type="button" class="local-pill">x</button>', target: '.local-pill', paint: GOOD_BADGE },
  ...([['stable', STEADY], ['variable', WATCH], ['stalled', WATCH], ['unstable', ACT]] as const).map(([level, paint]) => ({
    member: '.mc-stability-chip', html: `<span class="mc-stability-chip mc-stability-${level}">x</span>`,
    target: '.mc-stability-chip', paint,
  })),
  ...([['p-high', STEADY], ['p-mid', WATCH], ['p-low', ACT]] as const).map(([tier, paint]) => ({
    member: '.mc-bydate-mark', html: `<div class="mc-bydate ${tier}"><span class="mc-bydate-mark">x</span></div>`,
    target: '.mc-bydate-mark', paint,
  })),
  { member: '.bd-legend-chip', html: '<span class="bd-legend-chip">x</span>', target: '.bd-legend-chip',
    paint: keyed('--accent-4-rgb', '--accent-text') },
  ...([['alert', ACT], ['warn', WATCH]] as const).map(([severity, paint]) => ({
    member: '.coach-sev-tag', target: '.coach-sev-tag', paint,
    html: `<span class="coach-${severity}"><span class="coach-sev-tag">x</span></span>`,
  })),
  { member: '.coach-planned-tag', html: '<span class="coach-planned-tag">x</span>', target: '.coach-planned-tag',
    paint: { ...NEUTRAL, colour: '--text-faint' }, edge: 'dashed' },
  { member: '.export-tag', html: '<span class="export-tag">x</span>', target: '.export-tag', paint: NEUTRAL },
  ...([['green', keyed('--p50-rgb', '--p50')], ['amber', keyed('--p85-rgb', '--p85')], ['red', keyed('--p95-rgb', '--p95')],
    ['blue', keyed('--p70-rgb', '--p70')],
    ['neutral', { ...NEUTRAL, colour: '--text-faint' }]] as const).map(([band, paint]) => ({
    member: '.detail-age-band', html: `<span class="detail-age-band ${band}">x</span>`, target: '.detail-age-band', paint,
  })),
  { member: '.snapshot-row.current .snapshot-name::after', target: '.snapshot-name', pseudo: '::after', paint: ACCENT,
    html: '<div class="snapshot-row current"><span class="snapshot-name">x</span></div>' },
  { member: '.blocker-cluster-row::after', target: '.blocker-cluster-row', pseudo: '::after',
    html: '<button type="button" class="blocker-cluster-row" data-chip="3 items">x</button>',
    paint: { ...NEUTRAL, border: '--accent', colour: '--accent-text' } },
  { member: '#phoneIntegrityCue', html: '<div id="phoneIntegrityCue">x</div>', target: '#phoneIntegrityCue', paint: NEUTRAL },
  { member: '.kpi-chip', html: '<button type="button" class="kpi-chip">x</button>', target: '.kpi-chip', paint: NEUTRAL },
  { member: '.lt-chip', html: '<div class="lt-shared-legend"><button type="button" class="lt-chip">x</button></div>',
    target: '.lt-chip', paint: NEUTRAL },
  { member: '.inferred-badge', html: '<button type="button" class="inferred-badge">x</button>', target: '.inferred-badge',
    paint: ACCENT },
  { member: '.inferred-badge', html: '<button type="button" class="inferred-badge confirmed">x</button>',
    target: '.inferred-badge', paint: GOOD_BADGE },
  { member: '.restore-btn', html: '<button type="button" class="restore-btn">x</button>', target: '.restore-btn', paint: ACCENT },
  { member: '.chart-date-btn', html: '<button type="button" class="chart-date-btn">x</button>', target: '.chart-date-btn',
    paint: NEUTRAL },
  { member: '.quality-partial', html: '<button type="button" class="quality-partial">Partial</button>',
    target: '.quality-partial', paint: NEUTRAL },
  { member: '.limit-chip', html: '<button type="button" class="limit-chip">x</button>', target: '.limit-chip',
    paint: { ...NEUTRAL, colour: '--text-dim' } },
  { member: '.filter-pill', html: '<span class="filter-pill">x</span>', target: '.filter-pill', paint: NEUTRAL },
  { member: '.filter-pill', html: '<span class="filter-pill date">x</span>', target: '.filter-pill',
    paint: SELECTION },
  { member: '.filter-pill', html: '<span class="filter-pill chart-date">x</span>', target: '.filter-pill',
    paint: SELECTION },
  { member: '.hidden-chip', html: '<span class="hidden-chip">x</span>', target: '.hidden-chip', paint: NEUTRAL },
  { member: '.cause-chip', html: '<span class="cause-chip">x</span>', target: '.cause-chip', paint: NEUTRAL },
  { member: '.cause-chip', html: '<span class="cause-chip cause-chip-tag">x</span>', target: '.cause-chip', paint: ACCENT },
  { member: '.cause-chip', html: '<span class="cause-chip cause-chip-dep">x</span>', target: '.cause-chip',
    paint: { ...NEUTRAL, border: '--text-dim' } },
  { member: '.file-chip', html: '<span class="file-chip">x</span>', target: '.file-chip', paint: NEUTRAL, padBlock: '0px' },
  { member: '.board-switcher-source', html: '<span class="board-switcher-source">x</span>', target: '.board-switcher-source', paint: NEUTRAL },
  { member: '.usage-pr-freshness', html: '<span class="usage-pr-freshness">x</span>', target: '.usage-pr-freshness', paint: NEUTRAL },
];

const COUNT_BADGES = [
  { member: '.snapshot-btn .count', target: '.count',
    html: '<button type="button" class="btn btn-ghost snapshot-btn"><span class="count">3</span></button>' },
  { member: '.coach-count', target: '.coach-count', html: '<span class="coach-count">3</span>' },
];

// The remove controls a removable chip carries: members of the grammar, round like the chip that holds them.
const REMOVE_CONTROLS = ['.pill-x', '.cause-chip-remove', '.file-chip__eject'];

// Pill-shaped rules that are not chips, and the per-chart window chip's joined halves.
const PILL_OUTSIDE_THE_GRAMMAR = [
  '::-webkit-scrollbar-thumb', '.live-progress-track', '.live-progress-fill', '.cause-tag-add input',
  '.chart-date-btn.is-active', '.chart-date-clear',
];

test('every chip takes its shape and surface from the grammar', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await disableTransitions(page);
  const probes: Pick<Chip, 'html' | 'target' | 'pseudo'>[] = [...CHIPS, ...COUNT_BADGES];
  const styles = await page.evaluate(probes => {
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position: fixed; left: 0; top: 0';
    return probes.map(({ html, target, pseudo }) => {
      const holder = host.appendChild(document.createElement('div'));
      holder.innerHTML = html;
      const style = getComputedStyle(holder.querySelector(target)!, pseudo ?? null);
      return {
        padTop: style.paddingTop, padLeft: style.paddingLeft, minWidth: style.minWidth,
        radius: style.borderTopLeftRadius, edgeWidth: style.borderTopWidth, edgeStyle: style.borderTopStyle,
        background: style.backgroundColor, border: style.borderTopColor, colour: style.color,
      };
    });
  }, probes.map(({ html, target, pseudo }) => ({ html, target, pseudo })));

  const [space1, space2, space4] = await computed(page, 'paddingTop', ['--space-1', '--space-2', '--space-4']);
  const [pill] = await computed(page, 'borderTopLeftRadius', ['--r-pill']);

  for (const [i, chip] of CHIPS.entries()) {
    const [background, border, colour] =
      await computed(page, 'color', [chip.paint.background, chip.paint.border, chip.paint.colour]);
    expect.soft(styles[i], chip.html).toMatchObject({
      padTop: chip.padBlock ?? space1, padLeft: space2, radius: pill,
      edgeWidth: '1px', edgeStyle: chip.edge ?? 'solid', background, border, colour,
    });
  }
  for (const [i, badge] of COUNT_BADGES.entries()) {
    expect.soft(styles[CHIPS.length + i], badge.html)
      .toMatchObject({ padTop: '0px', padLeft: space1, minWidth: space4, radius: pill, edgeWidth: '0px' });
  }
});

// The drawing inside a verdict mark is 13px at stroke weight 2.6, so it holds its shape beside 2xs type; any other
// chip keeps the 1em, weight 2 default icon.
test('the icon inside a verdict mark is 13px at stroke weight 2.6', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await disableTransitions(page);
  const icon = '<svg class="icon icon-sm" aria-hidden="true"><use href="#icon-warning"/></svg>';
  const marks = [
    `<span class="coach-warn"><span class="coach-sev-tag">${icon}x</span></span>`,
    `<div class="mc-bydate p-mid"><span class="mc-bydate-mark">${icon}x</span></div>`,
    `<span class="mc-stability-chip mc-stability-variable">${icon}x</span>`,
  ];
  const control = `<span class="export-tag">${icon}x</span>`;
  const sizes = await page.evaluate(([marks, control]) => {
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position: fixed; left: 0; top: 0';
    return [...marks, control].map(html => {
      const holder = host.appendChild(document.createElement('div'));
      holder.innerHTML = html;
      const svg = holder.querySelector('svg')!;
      const style = getComputedStyle(svg);
      return { width: style.width, height: style.height, strokeWidth: style.strokeWidth };
    });
  }, [marks, control] as [string[], string]);
  expect(sizes.slice(0, 3), 'icons in the Coach tag, by-date mark and stability chip')
    .toEqual(Array(3).fill({ width: '13px', height: '13px', strokeWidth: '2.6px' }));
  expect(sizes[3], 'an icon in any other chip keeps the default weight').toMatchObject({ strokeWidth: '2px' });
});

test('no pill-shaped rule lives outside the grammar', async ({ page }) => {
  await page.goto(INDEX_HTML);
  // The comma parts of every rule, nested ones included, whose border-radius names the pill token.
  const parts = await page.evaluate(() => {
    const found: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule && rule.style.getPropertyValue('border-radius').includes('--r-pill')) {
          found.push(...rule.selectorText.split(',').map(part => part.trim()));
        }
        if ('cssRules' in rule) walk(rule.cssRules as CSSRuleList);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
    return found;
  });
  const members = [...new Set(CHIPS.map(chip => chip.member)), ...COUNT_BADGES.map(badge => badge.member), ...REMOVE_CONTROLS];

  // Fails when the var() text cannot be read back from a rule, which would leave the two checks below vacuous.
  expect(parts, 'pill-shaped rules found').toEqual(expect.arrayContaining(CHIPS.map(chip => chip.member)));
  expect(parts.filter(part => !members.includes(part) && !PILL_OUTSIDE_THE_GRAMMAR.includes(part)),
    'pill-shaped rules that are neither a chip nor listed outside the grammar').toEqual([]);
  // A member named by two pill rules has a second one at its site.
  expect(parts.filter((part, i) => members.includes(part) && parts.indexOf(part) !== i),
    'chips whose site rule restates the pill shape').toEqual([]);
});

// `hoverEdge` is the edge an enabled chip takes under the pointer; a toggle also has an off state. The joined
// halves of an active per-chart window chip carry their own focus ring, pinned in 'Active window chip' in
// perchart-window.spec.ts.
type Interactive = { html: string; target: string; rest: Paint; hoverEdge: string; toggle?: true; joined?: true };

// The pair src/script/11-rendering.js emits, in the state updateChartDateControl sets for a chart on its own window.
const ACTIVE_CHART_DATE = '<div class="chart-date-control is-active" role="group">'
  + '<button type="button" class="chart-date-btn is-active">x</button>'
  + '<button type="button" class="chart-date-clear">×</button></div>';

const INTERACTIVE: Interactive[] = [
  { html: '<button type="button" class="kpi-chip" aria-pressed="true">x</button>', target: '.kpi-chip',
    rest: NEUTRAL, hoverEdge: '--text-dim', toggle: true },
  { html: '<div class="lt-shared-legend"><button type="button" class="lt-chip" aria-pressed="true">x</button></div>',
    target: '.lt-chip', rest: { ...NEUTRAL, border: '--selection-ink' }, hoverEdge: '--text-dim', toggle: true },
  { html: '<button type="button" class="inferred-badge">x</button>', target: '.inferred-badge',
    rest: ACCENT, hoverEdge: 'rgb(var(--accent-rgb) / 0.6)' },
  { html: '<button type="button" class="inferred-badge confirmed">x</button>', target: '.inferred-badge',
    rest: GOOD_BADGE, hoverEdge: '--text-dim' },
  // new behaviour: the privacy pill is a button, so it takes the interactive chip grammar.
  { html: '<button type="button" class="local-pill">x</button>', target: '.local-pill',
    rest: GOOD_BADGE, hoverEdge: '--text-dim' },
  { html: '<button type="button" class="restore-btn">x</button>', target: '.restore-btn',
    rest: ACCENT, hoverEdge: 'rgb(var(--accent-rgb) / 0.6)' },
  { html: '<button type="button" class="chart-date-btn">x</button>', target: '.chart-date-btn',
    rest: NEUTRAL, hoverEdge: '--text-dim' },
  { html: '<button type="button" class="quality-partial">Partial</button>', target: '.quality-partial',
    rest: NEUTRAL, hoverEdge: '--text-dim' },
  { html: '<button type="button" class="limit-chip">x</button>', target: '.limit-chip',
    rest: { ...NEUTRAL, colour: '--text-dim' }, hoverEdge: '--text-dim' },
  { html: '<button type="button" class="kpi-chip chip-p50 active" aria-pressed="true">x</button>', target: '.kpi-chip',
    rest: { ...NEUTRAL, border: '--p50', colour: '--p50' }, hoverEdge: '--text-dim' },
  { html: ACTIVE_CHART_DATE, target: '.chart-date-btn', rest: SELECTION, hoverEdge: '--text-dim', joined: true },
  { html: ACTIVE_CHART_DATE, target: '.chart-date-clear', rest: SELECTION, hoverEdge: '--text-dim', joined: true },
];

const REMOVE_CONTROL_PROBES = [
  { html: '<span class="filter-pill">x<button type="button" class="pill-x">×</button></span>', target: '.pill-x' },
  { html: '<span class="cause-chip">x<button type="button" class="cause-chip-remove">×</button></span>',
    target: '.cause-chip-remove' },
  { html: '<span class="file-chip">x<button type="button" class="file-chip__eject">×</button></span>',
    target: '.file-chip__eject' },
];

// One row per probe, each after its own focusable anchor so keyboard Tab, not a programmatic focus, reaches it.
async function mountStateProbes(page: Page, probes: { html: string; target: string }[]) {
  await page.goto(INDEX_HTML);
  await disableTransitions(page);
  await page.evaluate(probes => {
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position: fixed; left: 50%; top: 20%; z-index: 2000; display: grid; gap: 8px';
    probes.forEach(({ html, target }, i) => {
      const row = host.appendChild(document.createElement('div'));
      row.innerHTML = `<a href="#" data-anchor="${i}">anchor</a> ${html}`;
      row.querySelector(target)!.setAttribute('data-probe', String(i));
    });
  }, probes.map(({ html, target }) => ({ html, target })));
}

async function resolve(page: Page, paint: Paint): Promise<Paint> {
  const [background, border, colour] = await computed(page, 'color', [paint.background, paint.border, paint.colour]);
  return { background, border, colour };
}

function paintOf(page: Page, i: number): Promise<Paint> {
  return page.locator(`[data-probe="${i}"]`).evaluate(el => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, border: style.borderTopColor, colour: style.color };
  });
}

async function expectKeyboardFocusRing(page: Page, i: number, label: string) {
  const probe = page.locator(`[data-probe="${i}"]`);
  await page.locator(`[data-anchor="${i}"]`).focus();
  await page.keyboard.press('Tab');
  await expect(probe, label).toBeFocused();
  expect.soft(await probe.evaluate(el => el.matches(':focus-visible')), `${label} keyboard focus`).toBe(true);
  await expect.soft(probe, label).toHaveCSS('outline-style', 'solid');
  await expect.soft(probe, label).toHaveCSS('outline-color', (await computed(page, 'color', ['--focus-ring']))[0]);
}

// Disabled dims the probe, and the pointer then leaves `rest` as it was.
async function expectDisabledIgnoresHover(page: Page, i: number, rest: Paint, label: string) {
  const probe = page.locator(`[data-probe="${i}"]`);
  await probe.evaluate(el => { (el as HTMLButtonElement).disabled = true; });
  await expect.soft(probe, label).toHaveCSS('opacity', (await computed(page, 'opacity', ['--disabled-opacity']))[0]);
  await expect.soft(probe, label).toHaveCSS('cursor', 'default');
  await probe.hover();
  expect.soft(await paintOf(page, i), `${label} disabled hover keeps the rest paint`).toEqual(rest);
  await page.mouse.move(0, 0);
  await probe.evaluate(el => { (el as HTMLButtonElement).disabled = false; });
}

test('an interactive chip has hover, keyboard focus, disabled and off states', async ({ page }) => {
  await mountStateProbes(page, INTERACTIVE);

  for (const [i, chip] of INTERACTIVE.entries()) {
    const probe = page.locator(`[data-probe="${i}"]`);
    const rest = await resolve(page, chip.rest);
    expect.soft(await paintOf(page, i), `${chip.html} rest`).toEqual(rest);
    await expect.soft(probe, chip.html).toHaveCSS('cursor', 'pointer');

    await probe.hover();
    expect.soft(await paintOf(page, i), `${chip.html} hover`)
      .toEqual(await resolve(page, { ...chip.rest, border: chip.hoverEdge }));
    await page.mouse.move(0, 0);

    if (!chip.joined) await expectKeyboardFocusRing(page, i, chip.html);
    await expectDisabledIgnoresHover(page, i, rest, chip.html);

    if (!chip.toggle) continue;
    await probe.evaluate(el => el.setAttribute('aria-pressed', 'false'));
    expect.soft(await paintOf(page, i), `${chip.html} off`)
      .toEqual(await resolve(page, { background: 'transparent', border: '--border', colour: '--text-faint' }));
    await probe.hover();
    expect.soft(await paintOf(page, i), `${chip.html} off hover`)
      .toEqual(await resolve(page, { background: 'transparent', border: '--text-dim', colour: '--text' }));
    await page.mouse.move(0, 0);
  }
});

test('a remove control has hover, keyboard focus and disabled states', async ({ page }) => {
  await mountStateProbes(page, REMOVE_CONTROL_PROBES);
  // A remove control has no edge, so its border colour follows its ink.
  const rest = await resolve(page, { background: 'transparent', border: '--text-faint', colour: '--text-faint' });
  const hover = await resolve(page, { background: '--surface', border: '--text', colour: '--text' });

  for (const [i, control] of REMOVE_CONTROL_PROBES.entries()) {
    const probe = page.locator(`[data-probe="${i}"]`);
    expect.soft(await paintOf(page, i), `${control.target} rest`).toEqual(rest);
    await expect.soft(probe, control.target).toHaveCSS('cursor', 'pointer');

    await probe.hover();
    expect.soft(await paintOf(page, i), `${control.target} hover`).toEqual(hover);
    await page.mouse.move(0, 0);

    await expectKeyboardFocusRing(page, i, control.target);
    await expectDisabledIgnoresHover(page, i, rest, control.target);
  }
});

// A selected option's paint; with no edge of its own, its border colour follows its ink.
type Selected = Paint & { shadow: string };

const TAB: Selected = { background: 'transparent', border: '--text', colour: '--text', shadow: 'var(--tab-underline)' };
const SEGMENT: Selected = { ...SELECTION, background: '--segment-tint', shadow: 'var(--ring-selected)' };

// `hook` is the class the family's script sets on the selected option.
const SEGMENTED: { html: string; hook: string; selected: Selected; radius: string }[] = [
  { html: '<div class="tab-strip"><button type="button">x</button></div>', hook: 'active', selected: TAB, radius: '--r-sm' },
  { html: '<div class="viewmode-toggle"><button type="button">x</button></div>', hook: 'active', selected: SEGMENT,
    radius: '--r-sm' },
  { html: '<div class="period-toggle"><button type="button">x</button></div>', hook: 'active', selected: SEGMENT,
    radius: '--r-sm' },
  // The flush family keeps its square options. Confidence colours have their own contract.
  { html: '<div class="kpi-seg"><button type="button">x</button></div>', hook: 'active', radius: '0px',
    selected: SEGMENT },
  { html: '<div class="coach-view-switch"><button type="button" class="coach-view-btn">x</button></div>',
    hook: 'is-active', selected: SEGMENT, radius: '--r-sm' },
];

test('a segmented option has rest, hover, keyboard focus, disabled and selected states', async ({ page }) => {
  await mountStateProbes(page, SEGMENTED.map(({ html }) => ({ html, target: 'button' })));
  const track = await resolve(page, { background: '--surface-2', border: '--border', colour: '--text' });
  const [trackRadius] = await computed(page, 'borderTopLeftRadius', ['--r-md']);
  const rest = await resolve(page, { background: 'transparent', border: '--text-dim', colour: '--text-dim' });
  const hover = await resolve(page, { background: 'transparent', border: '--text', colour: '--text' });

  for (const [i, family] of SEGMENTED.entries()) {
    const probe = page.locator(`[data-probe="${i}"]`);
    expect.soft(await probe.evaluate(el => {
      const style = getComputedStyle(el.parentElement!);
      return { background: style.backgroundColor, border: style.borderTopColor, edgeWidth: style.borderTopWidth,
        edgeStyle: style.borderTopStyle, radius: style.borderTopLeftRadius };
    }), `${family.html} track`).toEqual({ background: track.background, border: track.border, edgeWidth: '1px',
      edgeStyle: 'solid', radius: trackRadius });

    expect.soft(await paintOf(page, i), `${family.html} rest`).toEqual(rest);
    await expect.soft(probe, family.html).toHaveCSS('border-top-width', '0px');
    await expect.soft(probe, family.html)
      .toHaveCSS('border-top-left-radius', (await computed(page, 'borderTopLeftRadius', [family.radius]))[0]);
    await expect.soft(probe, family.html).toHaveCSS('cursor', 'pointer');

    await probe.hover();
    expect.soft(await paintOf(page, i), `${family.html} hover`).toEqual(hover);
    await page.mouse.move(0, 0);

    await expectKeyboardFocusRing(page, i, family.html);
    await expectDisabledIgnoresHover(page, i, rest, family.html);

    await probe.evaluate((el, hook) => el.classList.add(hook), family.hook);
    const selected = await resolve(page, family.selected);
    const [shadow] = await computed(page, 'boxShadow', [family.selected.shadow]);
    expect.soft(await paintOf(page, i), `${family.html} selected`).toEqual(selected);
    await expect.soft(probe, `${family.html} selected`).toHaveCSS('box-shadow', shadow);
    await probe.hover();
    expect.soft(await paintOf(page, i), `${family.html} selected hover keeps the selected paint`).toEqual(selected);
    await page.mouse.move(0, 0);
  }
});
