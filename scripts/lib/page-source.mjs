import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { PIECES } from '../build-concat.mjs';

// The page's script pieces, loaded into a fresh context for the Node tests. Paths resolve from the working
// directory, the repository root.

/**
 * The named `src/script` pieces as one script, in the caller's order: pieces rely on hoisting across files.
 * @param {string[]} names piece names without folder or extension, such as `02d-percentiles`
 */
export function pageSource(names) {
  const unknown = names.filter((name) => !PIECES.includes(`script/${name}.js`));
  if (unknown.length) throw new Error(`no such page piece: ${unknown.join(', ')}`);
  return names.map((name) => readFileSync(resolve('src/script', `${name}.js`), 'utf8')).join('\n');
}

export function usageReferenceEngineSource() {
  return readFileSync(resolve('tests/_usage-reference-engine.js'), 'utf8');
}

/**
 * Runs `source` once in a context made from `globals`. `page` holds the named values; a name may be an
 * expression such as `...usageReferenceEngine()`, and one the source does not define throws.
 * @param {string} source
 * @param {string[]} names
 * @param {vm.Context} [globals]
 */
export function loadPage(source, names, globals = {}) {
  const context = vm.createContext(globals);
  vm.runInContext(source, context);
  const page = vm.runInContext(`({ ${names.join(', ')} })`, context);
  return { context, page };
}
