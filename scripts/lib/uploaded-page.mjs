import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';
import { PIECES } from '../build-concat.mjs';

// The shipped page with a file uploaded into it, for Node tests whose figures live in `state` or in a
// function's return value. There is no document: nothing here renders.

// These pieces need a document while they load.
const NEEDS_DOCUMENT = ['06b-chart-theme', '23-snapshot-store', '25-init', '26-rehydration', '27-tweaks-panel'];

// Functions an upload reaches that only touch the screen.
const SCREEN_ONLY = ['closeBreakdownMenu', 'closeToolsPanel', 'usageDeactivate', 'destroyAllCharts', 'closeItemDetail',
  'closeStageEditorModal', 'liveHideReasonDock', 'setFileStatus', 'boardSyncClear'];

/** @param {Date|number} now */
const fixedClock = (now) => `{
  const RealDate = Date;
  Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [${+now}])); }
    static now() { return ${+now}; }
  };
}`;

function browserGlobals() {
  const stored = new Map();
  return {
    console, structuredClone, URL, setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: {
      getItem: (/** @type {string} */ key) => stored.get(key) ?? null,
      setItem: (/** @type {string} */ key, /** @type {unknown} */ value) => { stored.set(key, String(value)); },
      removeItem: (/** @type {string} */ key) => { stored.delete(key); },
    },
    location: { hostname: '' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
  };
}

/**
 * Loads the page and uploads `text` through its own CSV path, throwing the page's message if it is refused.
 * The context's `state` is the page's own object.
 * @param {string|null} text `null` skips the upload, for tests that build their own rows
 * @param {string} [fileName]
 * @param {{ now?: Date|number }} [options] `now` fixes `Date` inside the context
 */
export function loadUploadedPage(text, fileName, { now } = {}) {
  const names = PIECES.filter((piece) => piece.startsWith('script/'))
    .map((piece) => piece.slice('script/'.length, -'.js'.length))
    .filter((name) => !NEEDS_DOCUMENT.includes(name));
  const source = [
    'var window = globalThis;',
    now === undefined ? '' : fixedClock(now),
    readFileSync(resolve('vendor/papaparse.min.js'), 'utf8'),
    pageSource(names),
  ].join('\n');
  const { context, page } = loadPage(source, ['state'], browserGlobals());
  context.state = page.state;

  /** @type {string[]} */
  const errors = [];
  context.showError = (/** @type {string} */ message) => { errors.push(message); };
  for (const name of SCREEN_ONLY) context[name] = () => {};
  // `applyFilters()` is the first thing the page's `refresh()` does.
  context.renderDashboard = context.refresh = () => context.applyFilters();

  // A later message is the page failing to show the first one without a document.
  if (text !== null && context.parseCSVFromText(text, fileName, false) !== true) throw new Error(errors[0]);
  return context;
}
