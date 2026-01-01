import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PIECES } from '../build-concat.mjs';
import { parseTokenSheet, stylePieces, TOKEN_SELECTORS } from './design-token-sheet.mjs';

// The source-reading half of the design-token contract; tests/design-tokens.spec.ts keeps the checks
// that read the rendered page.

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
