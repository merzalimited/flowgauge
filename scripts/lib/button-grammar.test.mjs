import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The source half of the base button contract; tests/button-grammar.spec.ts renders it.

// Every <button> written in src/ carries `.btn` unless it sits outside the base. A selector here is one
// simple part: `.class` or `[attr]`.
const OUTSIDE_THE_BASE = [
  ['.linklike', 'a button dressed as a link'],
  ['.usage-flow-pick', 'hit area: a Token flow tool pick over the plot'],
  ['[data-tab]', 'segmented-control option: the view tab strip'],
  ['[data-bd]', 'segmented-control option: the breakdown toggle'],
  ['[data-period]', 'segmented-control option: a period toggle'],
  ['[data-choice]', 'segmented-control option: a Tweaks setting\'s choices'],
  ['[data-usage-option]', 'segmented-control option: a Usage chart switch'],
  ['[data-quality-mode]', 'segmented-control option: the Quality chart switch'],
  ['[data-epic-level]', 'segmented-control option: the Epic confidence switch'],
  ['[data-epic-confidence]', 'segmented-control option: the Epic Inspector confidence cards'],
  ['[data-scatterview]', 'segmented-control option: a scatter-view toggle'],
  ['[data-theme-val]', 'segmented-control option: the theme toggle'],
  ['[data-val]', 'segmented-control option: the SLE picker, and the KPI chips'],
  ['.coach-view-btn', 'segmented-control option: the Coach view switch'],
  ['[data-epic-filter]', 'chip: an Epic filter'],
  ['.kpi-chip', 'chip'],
  ['.lt-chip', 'chip'],
  ['.limit-chip', 'chip'],
  ['.quality-partial', 'chip: partial Quality coverage'],
  ['.export-chip', 'tile surface: an export choice in the chart grid'],
  ['.restore-btn', 'chip: a hidden tile\'s Restore'],
  ['.inferred-badge', 'badge'],
  ['.file-chip__eject', 'the eject control inside the file chip'],
  ['.pill-x', 'the remove control inside a filter pill'],
  ['.cause-chip-remove', 'the remove control inside a cause chip'],
  ['.chart-date-btn', 'the per-chart window chip'],
  ['.chart-date-clear', 'the per-chart window chip\'s clear control'],
  ['.live-board-action', 'menu item inside a popup'],
  ['.connect-source-tab', 'tab surface: the connect-source rail'],
  ['.coach-guide-nav', 'row surface: the Coach guide list'],
  ['.coach-row-header', 'row surface: a Coach finding row'],
  ['.mc-evidence-toggle', 'row surface: the forecast evidence disclosure'],
  ['.blocker-cluster-row', 'row surface: a blocker cluster'],
  ['.blocked-item', 'row surface: a blocked item'],
  ['.epic-opener', 'row surface: an Epic inspection action'],
  ['.export-tile', 'tile surface: an export choice'],
  ['.kpi-tile-action', 'tile surface: a KPI list action'],
  ['.board-switcher-pick', 'row surface: a board in the Boards switcher'],
  ['.brand-home', 'the wordmark'],
  ['.local-pill', 'chip: the web privacy cue, which opens Privacy and terms'],
];

// Blank comments, keeping line numbers, so a <button> mentioned in prose is not read as markup.
function stripComments(source) {
  return source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm, comment => comment.replace(/[^\n]/g, ' '));
}

// Each character outside a `${...}` interpolation with its index, and a space where an interpolation closes.
function* outsideInterpolation(source, start = 0) {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source.startsWith('${', i)) { depth++; i++; } else if (depth && source[i] === '{') depth++;
    else if (depth && source[i] === '}') { if (!--depth) yield [i, ' ']; } else if (!depth) yield [i, source[i]];
  }
}

// The index of the tag's closing `>`, skipping any inside an interpolation.
function tagEnd(source, start) {
  for (const [i, char] of outsideInterpolation(source, start)) if (char === '>') return i;
  throw new Error(`unclosed <button at ${start}`);
}

// Interpolations become a space: a class they add is conditional, so only the literal tokens count.
function withoutInterpolation(tag) {
  return Array.from(outsideInterpolation(tag), ([, char]) => char).join('');
}

function siteOf(file, line, tag) {
  const attrs = new Map();
  const body = withoutInterpolation(tag).replace(/\\(["'])/g, '$1').slice('<button'.length);
  for (const m of body.matchAll(/([\w:-]+)(?:\s*=\s*(["'])(.*?)\2)?/g)) attrs.set(m[1], m[3] ?? '');
  return { where: `${file}:${line}`, classes: (attrs.get('class') ?? '').split(/\s+/).filter(Boolean), attrs };
}

// Every `<button` tag, and every createElement('button') with the className literal assigned within the eight
// lines after it (none found reads as a button with no class).
function buttonSites() {
  const scripts = readdirSync(resolve('src/script')).filter(f => f.endsWith('.js'));
  const sites = [];
  for (const file of ['src/shell/03-shell.html', ...scripts.map(f => `src/script/${f}`)]) {
    const source = stripComments(readFileSync(resolve(file), 'utf8'));
    for (const m of source.matchAll(/<button(?=[\s>])/g)) {
      const line = source.slice(0, m.index).split('\n').length;
      sites.push(siteOf(file, line, source.slice(m.index, tagEnd(source, m.index) + 1)));
    }
    const lines = source.split('\n');
    lines.forEach((text, i) => {
      if (!/createElement\((['"`])button\1\)/.test(text)) return;
      const className = lines.slice(i + 1, i + 9).join('\n').match(/\.className\s*=\s*(['"`])(.*?)\1/);
      sites.push(siteOf(file, i + 1, className ? `<button class="${className[2]}">` : '<button>'));
    });
  }
  return sites;
}

function matches(site, selector) {
  return selector.startsWith('.') ? site.classes.includes(selector.slice(1)) : site.attrs.has(selector.slice(1, -1));
}

test('every button carries the base class', () => {
  assert.deepEqual(buttonSites().filter(site => !site.classes.includes('btn')
    && !OUTSIDE_THE_BASE.some(([selector]) => matches(site, selector))).map(site => site.where),
  [], 'buttons without .btn that are not outside the base');
});

// Each removes a connection or discards stored data, so none may read as the primary action.
const DESTRUCTIVE_ACTIONS = [
  ['#githubDisconnectBtn', 'Disconnect on the Connect to GitHub card'],
  ['#liveProjectDisconnect', 'Disconnect Jira on the connect screen'],
  ['#coachAiDisconnect', 'Disconnect in the Coach'],
  ['#forgetCachedBtn', 'Forget on the cached dataset'],
  ['.delete-confirm-btn', 'Confirm on a snapshot delete'],
  ['#usageDeleteConfirm', 'Delete usage data in the Usage view'],
  ['#sourceDeleteSavedBtn', 'Delete saved copy in the Filters drawer'],
  ['.board-switcher-delete', 'Delete on a board in the Boards switcher'],
  ['#boardSwitcherDeleteUnreadable', 'Delete unreadable copies in the Boards switcher'],
];

test('every destructive action carries the destructive tone', () => {
  const sites = buttonSites();
  for (const [selector, action] of DESTRUCTIVE_ACTIONS) {
    const found = sites.filter(site => selector.startsWith('#')
      ? site.attrs.get('id') === selector.slice(1) : site.classes.includes(selector.slice(1)));

    assert.equal(found.length, 1, `${action} (${selector}) is written once in src/: ${found.map(site => site.where)}`);
    for (const site of found) {
      for (const name of ['btn', 'btn-ghost', 'btn-danger']) {
        assert.ok(site.classes.includes(name), `${action} at ${site.where} lacks ${name}`);
      }
      assert.ok(!site.classes.includes('btn-primary'), `${action} at ${site.where} reads as primary`);
    }
  }
});
