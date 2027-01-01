import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Linter } from 'eslint';
import { Parser } from 'htmlparser2';
import { PIECES } from '../build-concat.mjs';
import { parseTokenSheet, stylePieces, TOKEN_SELECTORS } from './design-token-sheet.mjs';

// The source-reading half of the design-token contract, the built page's inline script included;
// tests/design-tokens.spec.ts keeps the checks that read the rendered page.

const LABEL_TRACKING = ['0.15em', '0.1em', '0.08em'];
const BREAKPOINTS = [560, 640, 700, 860, 1000, 1100, 1180, 1400];

// CSS Color 4 named colours, less `transparent` and `currentcolor`, which carry no colour of their own.
const NAMED_COLOURS = [
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black', 'blanchedalmond',
  'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse', 'chocolate', 'coral', 'cornflowerblue',
  'cornsilk', 'crimson', 'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey',
  'darkkhaki', 'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon',
  'darkseagreen', 'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise', 'darkviolet', 'deeppink',
  'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen', 'fuchsia',
  'gainsboro', 'ghostwhite', 'gold', 'goldenrod', 'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink',
  'indianred', 'indigo', 'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue',
  'lightcoral', 'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey', 'lightpink',
  'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray', 'lightslategrey', 'lightsteelblue',
  'lightyellow', 'lime', 'limegreen', 'linen', 'magenta', 'maroon', 'mediumaquamarine', 'mediumblue',
  'mediumorchid', 'mediumpurple', 'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise',
  'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin', 'navajowhite', 'navy', 'oldlace',
  'olive', 'olivedrab', 'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise',
  'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple', 'rebeccapurple',
  'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell', 'sienna',
  'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow', 'springgreen', 'steelblue', 'tan', 'teal',
  'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'white', 'whitesmoke', 'yellow', 'yellowgreen',
];

// `rgb(var(--accent-rgb) / 0.12)` reads as `rgb() / 0.12)`, no colour, while a fallback such as
// `var(--border-soft, rgba(255,255,255,0.03))` keeps its raw colour visible.
const withoutVarNames = (value) => value.replace(/var\(\s*--[\w-]+\s*,?/g, '');
const nonZero = (re) => (value) => [...value.matchAll(re)].filter(m => parseFloat(m[1]) !== 0).length;
const namedColour = new RegExp(`(?<![\\w-])(${NAMED_COLOURS.join('|')})(?![\\w-])`, 'gi');
const colourCount = (value) =>
  (value.match(/#[0-9a-f]{3,8}\b/gi) ?? []).length +
  (value.match(/\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*[\d.]|\bcolor\(\s*[\d.a-z-]/gi) ?? []).length +
  (value.match(/color-mix\(/gi) ?? []).length +
  (value.match(namedColour) ?? []).length;
// A 1px nudge is a hairline, not a step on the spacing scale.
const pxCount = (value) =>
  [...value.matchAll(/(?<![\w.])(-?\d*\.?\d+(?:e[+-]?\d+)?)px\b/gi)].filter(m => ![0, 1].includes(Math.abs(parseFloat(m[1])))).length;
// Any number not inside an identifier or a hex colour, with or without a unit.
const numberCount = nonZero(/(?<![\w.#-])(-?\d*\.?\d+)/g);
const durationCount = nonZero(/(\d*\.?\d+)(ms|s)\b/g);

// Commas inside parentheses, as in `cubic-bezier(0.2, 0, 0, 1)`, do not separate items.
function topLevelItems(value) {
  const items = [''];
  let depth = 0;
  for (const ch of value) {
    if (ch === ',' && depth === 0) { items.push(''); continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    items[items.length - 1] += ch;
  }
  return items.map(item => item.trim());
}

// `value` has its var() names stripped; `raw` is the declaration as written, for a rule that must see a token.
const RATCHET_RULES = {
  colour: (prop, value) =>
    ['box-shadow', 'text-shadow', 'mask-image', '-webkit-mask-image'].includes(prop) ? 0 : colourCount(value),
  spacing: (prop, value) =>
    /^(margin|padding)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$|^(row-|column-)?gap$|^(top|right|bottom|left)$|^inset(-(block|inline)(-(start|end))?)?$/.test(prop)
      ? pxCount(value) : 0,
  shadow: (prop, value) =>
    (prop === 'box-shadow' || prop === 'text-shadow') && value !== 'none' && (numberCount(value) > 0 || colourCount(value) > 0) ? 1 : 0,
  zIndex: (prop, value) => (prop === 'z-index' && /\d/.test(value) ? 1 : 0),
  duration: (prop, value) => (/^(transition|animation)(-duration|-delay)?$/.test(prop) ? durationCount(value) : 0),
  // An omitted timing function is CSS's `ease`, so every item must name the token itself.
  easing: (prop, _value, raw) =>
    /^(transition|animation)(-timing-function)?$/.test(prop)
      ? topLevelItems(raw).filter(item => item !== 'none' && !item.includes('var(--ease)')).length
      : 0,
};

describe('design tokens', () => {
  test('uppercase lives only in the label grammar, on three trackings', () => {
    const rules = new Map();
    for (const d of parseTokenSheet().declarations) rules.set(d.ruleStart, [...(rules.get(d.ruleStart) ?? []), d]);
    const isUppercase = (rule) => rule.some(d => d.prop === 'text-transform' && /^uppercase(\s*!important)?$/i.test(d.value));
    const grammar = [...rules.values()].filter(isUppercase);
    for (const rule of grammar) {
      assert.deepEqual(rule.map(d => d.prop).sort(), ['letter-spacing', 'text-transform'], `${rule[0].line}: ${rule[0].selector}`);
    }
    assert.deepEqual(grammar.map(rule => rule.find(d => d.prop === 'letter-spacing')?.value), LABEL_TRACKING);
    const members = grammar.flatMap(rule => topLevelItems(rule[0].selector));
    assert.deepEqual(members.filter((part, i) => members.indexOf(part) !== i), [], 'a label sits in one tier');
    const restated = [...rules.values()]
      .filter(rule => !isUppercase(rule) && topLevelItems(rule[0].selector).some(part => members.includes(part)))
      .flat()
      .filter(d => d.prop === 'text-transform' || d.prop === 'letter-spacing')
      .map(d => `${d.line}: ${d.selector} { ${d.raw} }`);
    assert.deepEqual(restated, []);
  });

  test('per-property ratchet over the token sheet', () => {
    const { tokenBlocks, declarations } = parseTokenSheet();
    // A detector that finds nothing would pass every property, so prove it read the sheet.
    assert.deepEqual(tokenBlocks, TOKEN_SELECTORS);
    assert.ok(declarations.length > 1000);
    for (const property of Object.keys(RATCHET_RULES)) {
      const sites = declarations.filter(d => RATCHET_RULES[property](d.prop, withoutVarNames(d.value), d.value) > 0);
      assert.deepEqual(
        sites.map(d => `${d.line}: ${d.selector} { ${d.raw} }`),
        [],
        `${property}: raw values outside the token blocks. Use a token instead`,
      );
    }
  });

  test('the sheet reader lists the style files in the order the build assembles them', () => {
    assert.deepEqual(stylePieces(), PIECES.filter(piece => piece.startsWith('style/')));
  });

  test('every layout width query sits on the breakpoint ladder', () => {
    const generated = ['01-fonts.html', '02-vendor-libs.html'];
    const files = ['shell', 'style', 'script'].flatMap(dir =>
      readdirSync(resolve('src', dir))
        .filter(name => !generated.includes(name))
        .map(name => join('src', dir, name)));
    const maxWidths = new Set();
    let styleQueries = 0;
    for (const file of files) {
      const text = readFileSync(resolve(file), 'utf8');
      const queries = file.endsWith('.js')
        ? [...text.matchAll(/matchMedia\(\s*(['"`])(.*?)\1/g)].map(match => match[2])
        : [...text.matchAll(/@(?:media|container)\b([^{]*)\{/gi)].map(match => match[1]);
      if (file.endsWith('.css')) styleQueries += queries.length;
      if (file.endsWith('.js')) {
        assert.equal(queries.length, (text.match(/matchMedia\(/g) ?? []).length,
          `${file}: a matchMedia query must be a string literal so its width can be checked`);
      }
      for (const query of queries) {
        const conditions = [...query.matchAll(/\(\s*(min|max)-width\s*:\s*(\d+)px\s*\)/gi)];
        // Every `width` mention must be a strict condition, so em values, (width: Npx), ranges and device-width all fail.
        const mentions = (query.match(/width/gi) ?? []).length;
        assert.equal(conditions.length, mentions, `${file}: ${query.trim()} must write each width condition as (min-width: Npx) or (max-width: Npx) in whole px`);
        for (const [condition, rawKind, value] of conditions) {
          const kind = rawKind.toLowerCase();
          const px = parseInt(value, 10);
          const onLadder = kind === 'max' ? BREAKPOINTS.includes(px) : BREAKPOINTS.includes(px - 1);
          assert.equal(onLadder, true, `${file}: ${condition} is off the ladder; reuse a listed width or add it to docs/DESIGN-SYSTEM.md section 6 and BREAKPOINTS`);
          if (kind === 'max') maxWidths.add(px);
        }
      }
    }
    // A detector that finds nothing would pass every check above, so prove it read the sources, the stylesheet included.
    assert.ok(styleQueries > 0, 'the scan read no @media or @container rule from src/style');
    assert.deepEqual([...maxWidths].sort((a, b) => a - b), BREAKPOINTS);
  });
});

// Every custom property a non-token rule declares belongs to a listed family, every rule declaring a
// member of a family declares all of it, and every family is declared somewhere.
function familyViolations(declarations, families) {
  const custom = declarations.filter(d => d.prop.startsWith('--'));
  const violations = custom
    .filter(d => !families.some(f => f.includes(d.prop)))
    .map(d => `${d.line}: ${d.selector} { ${d.raw} } belongs to no family`);
  for (const family of families) {
    const declaring = custom.filter(d => family.includes(d.prop));
    if (!declaring.length) violations.push(`${family.join(', ')} is declared by no rule`);
    for (const rule of new Set(declaring.map(d => d.ruleStart))) {
      const own = declaring.filter(d => d.ruleStart === rule);
      for (const name of family.filter(n => !own.some(d => d.prop === n))) {
        violations.push(`${own[0].line}: ${own[0].selector} declares ${own[0].prop} without ${name}`);
      }
    }
  }
  return violations;
}

describe('design tokens', () => {
  // existing behaviour
  test('no literal font-size / font-weight / line-height / border-radius / font stack survives in the stylesheet: calculation', () => {
    // Every custom property referenced outside the token blocks is declared in one, so a
    // var() can never resolve to nothing and silently drop its declaration.
    const { tokenNames, declarations } = parseTokenSheet();
    const runtimeProperties = [
      '--chrome-h', // set on the root from the sticky chrome's height (25-init.js)
      '--sm-cols', // set on the small-multiples grid from its group count (19b-chart-payloads.js)
      '--dist-row', '--dist-viz-h', // inline styles on the distribution tile (13c-headline-tiles.js)
      '--kpi-rise-delay', // set per rising KPI cluster (13c-headline-tiles.js)
      '--usage-kpi-room', // set on a KPI card from the room beside its popover (01g-usage-results.js)
    ];
    // Component-scoped properties declared by a rule of this sheet rather than a token block, in
    // families a rule declares together, so no variant can rename or drop one member unnoticed.
    const sheetFamilies = [['--sev'], ['--lc-top'], ['--coach-viz-w'], ['--coach-bubble-size'], ['--kpi-tile'], ['--usage-waterfall-height'], ['--usage-kpi-gap'],
      ['--epic-work-rgb'], ['--epic-confidence-ink', '--epic-confidence-rgb']];
    const sheetProperties = sheetFamilies.flat();
    assert.deepStrictEqual(familyViolations(declarations, sheetFamilies), []);
    const localProperties = [...runtimeProperties, ...sheetProperties];
    const undeclared = declarations
      .flatMap(d => [...d.value.matchAll(/var\(\s*(--[\w-]+)/g)].map(m => ({ d, name: m[1] })))
      .filter(({ name }) => !tokenNames.has(name) && !localProperties.includes(name))
      .map(({ d, name }) => `${d.line}: ${d.selector} { ${d.raw} } -> ${name}`);
    assert.deepStrictEqual(undeclared, []);
  });

  // Colour says one thing at a time (docs/DESIGN-SYSTEM.md): a percentile or confidence token colours only what
  // shows a percentile or a forecast confidence, and a state token colours only application chrome and an Act or
  // Watch verdict mark. Adding a reader means adding it to a list below, which is the moment to check it earns the colour.
  // existing behaviour
  test('percentile and state colour tokens are read only where the design system allows: calculation', () => {
    const PERCENTILE_READERS = [
      // Sprint headline, forecast ladder and calendar
      '.mc-sprint-headline .mc-num',
      '.mc-result-row.p50', '.mc-result-row.p50 .mc-result-label', '.mc-result-row.p50 .mc-result-value .mc-num',
      '.mc-result-row.p70', '.mc-result-row.p70 .mc-result-label', '.mc-result-row.p70 .mc-result-value .mc-num',
      '.mc-result-row.p85', '.mc-result-row.p85 .mc-result-label', '.mc-result-row.p85 .mc-result-value .mc-num',
      '.mc-result-row.p95', '.mc-result-row.p95 .mc-result-label', '.mc-result-row.p95 .mc-result-value .mc-num',
      '.mc-cal-day.mc-cal-p50', '.mc-cal-day.mc-cal-p70', '.mc-cal-day.mc-cal-p85', '.mc-cal-day.mc-cal-p95',
      '.mc-cal-swatch.mc-cal-p50', '.mc-cal-swatch.mc-cal-p70', '.mc-cal-swatch.mc-cal-p85', '.mc-cal-swatch.mc-cal-p95',
      // Service Level Expectation headline and its confidence picker
      '.kpi.headline.sle-c70 .sle-qualifier', '.kpi.headline.sle-c85 .sle-qualifier',
      '.kpi.headline.sle-c95 .sle-qualifier, .kpi.headline.sle-c98 .sle-qualifier',
      '[data-kpi-seg="sle-confidence"] button[data-val="70"].active', '[data-kpi-seg="sle-confidence"] button[data-val="85"].active',
      '[data-kpi-seg="sle-confidence"] button[data-val="95"].active, [data-kpi-seg="sle-confidence"] button[data-val="98"].active',
      // Distribution strip and its chips
      '.kpi.distribution .dist-line',
      '.kpi.distribution .dist-mark.p50', '.kpi.distribution .dist-mark.p70', '.kpi.distribution .dist-mark.p85',
      '.kpi.distribution .dist-mark.p95', '.kpi.distribution .dist-mark.p98',
      '.kpi-chip.active.chip-p50', '.kpi-chip.active.chip-p70', '.kpi-chip.active.chip-p85',
      '.kpi-chip.active.chip-p95', '.kpi-chip.active.chip-p98',
      // Coach ladder
      '.coach-ladder-pct[data-pct="p50"]', '.coach-ladder-pct[data-pct="p70"]', '.coach-ladder-pct[data-pct="p85"]',
      '.coach-ladder-pct[data-pct="p95"]', '.coach-ladder-pct[data-pct="p98"]',
      // Epic forecast bands and confidence markers
      '.epic-timeline-band', ".epic-timeline[data-censored='true'] .epic-timeline-band",
      '[data-epic-confidence="50"]', '[data-epic-confidence="70"]',
      '[data-epic-confidence="85"]', '[data-epic-confidence="95"]',
      // Item detail age band
      '.detail-age-band.amber', '.detail-age-band.blue', '.detail-age-band.green', '.detail-age-band.red',
      // The Aging chart's band key, which names the percentile bands the phone gutter holds as ranks only
      '.aging-band-key li[data-pct="p50"]', '.aging-band-key li[data-pct="p85"]', '.aging-band-key li[data-pct="p95"]',
      // Usage pull request label naming the 85th percentile, and the cost bar fill of a pull request above it
      '.usage-pr-percentile', '.usage-pr-cost-fill-p85',
      // Storefront chart guide, which depicts the 85th percentile line
      '.empty-state-chart .g-pct',
      // Chrome: application state borrowing the channel as its own tint, not a percentile
      '.error-banner',
    ];
    const STATE_READERS = [
      // Destructive controls
      '.btn-danger', '.btn-danger:hover:not(:disabled, [aria-disabled="true"]), .btn-danger:active:not(:disabled, [aria-disabled="true"])', '.live-board-action-danger',
      // Failed operations
      '.error-banner', '.coach-ai-error', '.live-connect-status.live-connect-error', '.board-switcher-status.is-error',
      '.detail-actions .copy-feedback.failed',
      '.page-banner.live-credential-failed .pb-icon, .live-credential-failed .pb-body > span',
      // Completed operations and the header badges
      '.saved-cue .tick', '.btn-icon.github-copy-btn[data-copied]', '.local-pill',
      '.inferred-badge.confirmed', '.inferred-badge.confirmed::before',
      // The live board's connection dot
      '.live-board-btn .live-dot',
      // Act (--bad) and Watch (--warn) verdict marks: the Coach tag, the stability chip and the by-date mark,
      // the Coach bar, the by-date figure and the sample guard's icon
      '.coach-alert .coach-sev-tag, .mc-stability-unstable, .mc-bydate.p-low .mc-bydate-mark',
      '.coach-warn .coach-sev-tag, .mc-stability-variable, .mc-stability-stalled, .mc-bydate.p-mid .mc-bydate-mark',
      '.coach-card.coach-alert', '.coach-card.coach-warn',
      '.mc-bydate.p-low .mc-num', '.mc-bydate.p-mid .mc-num',
      '.mc-sample-guard.disable .mc-guard-icon', '.mc-sample-guard.warn .mc-guard-icon',
    ];
    const { declarations } = parseTokenSheet();
    const readers = (token) =>
      [...new Set(declarations.filter(d => token.test(d.value)).map(d => d.selector))];
    const stray = (found, allowed) => ({
      unexpected: found.filter(s => !allowed.includes(s)).sort(),
      missing: allowed.filter(s => !found.includes(s)).sort(),
    });
    const none = { unexpected: [], missing: [] };
    assert.deepStrictEqual(stray(readers(/var\(\s*--(p\d+|conf\d+)(-rgb)?\s*[,)]/), PERCENTILE_READERS), none);
    assert.deepStrictEqual(stray(readers(/var\(\s*--(good|warn|warn-edge|bad)\s*[,)]/), STATE_READERS), none);

    // The inline script reads the state tokens only for the Snapshots storage meter and the percentile channel
    // only for the three export glyphs that depict the percentile scale. The count covers the string and template
    // literals of the inline script, read through a tokenizer, so a comment cannot change it.
    const scripts = [];
    let inline = false;
    const parser = new Parser({
      onopentag(name, attributes) {
        if (name !== 'script' || attributes.src !== undefined) return;
        inline = true;
        scripts.push('');
      },
      ontext(text) { if (inline) scripts[scripts.length - 1] += text; },
      onclosetag(name) { if (name === 'script') inline = false; },
    });
    parser.end(readFileSync(resolve('index.html'), 'utf8'));
    const linter = new Linter();
    linter.verify(scripts.join('\n'), { languageOptions: { ecmaVersion: 'latest', sourceType: 'script' } });
    const source = linter.getSourceCode();
    assert.notStrictEqual(source, null);
    const literals = source.ast.tokens.filter(t => t.type === 'String' || t.type === 'Template').map(t => t.value);
    const count = (token) =>
      literals.reduce((n, v) => n + [...v.matchAll(new RegExp(`var\\(\\s*${token}\\s*[,)]`, 'g'))].length, 0);
    assert.deepStrictEqual({ bad: count('--bad'), warn: count('--warn'), good: count('--good'), p95Rgb: count('--p95-rgb') },
      { bad: 1, warn: 1, good: 0, p95Rgb: 3 });
  });
});
