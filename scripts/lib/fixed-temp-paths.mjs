// fixed-temp-paths.mjs — the guard that finds a fixed /tmp path in a test source. It is kept out of
// repo-invariants.mjs because the Windows hook lane loads that module with no packages installed.

import { stripTypeScriptTypes } from 'node:module';
import { parse, tokenize } from 'espree';

// ── No test names a fixed /tmp path ──────────────────────────────────────────
//
// A test that writes at a fixed /tmp path collides with a second run and leaves
// its files behind. Tokenised rather than matched by regex, so a comment or a
// regular expression that mentions /tmp is not a hit.

/** The value a string literal's or a template's first chunk evaluates to, escapes decoded. A template chunk that
 * cannot be decoded as an untagged template (a tagged template may hold any escape) is read as written.
 * @param {string} raw the literal as written, quotes or backtick included, a template chunk without its closing `${`
 * @param {boolean} template
 * @returns {string} */
function literalValue(raw, template) {
  const options = { ecmaVersion: /** @type {const} */ ('latest'), sourceType: /** @type {const} */ ('module') };
  if (!template) return /** @type {any} */ (parse(raw, options).body[0]).expression.value;
  try {
    const statement = parse(`${raw}\``, options).body[0];
    return /** @type {any} */ (statement).expression.quasis[0].value.cooked;
  } catch {
    return raw.slice(1);
  }
}

/** Lines of string and template literals whose evaluated text starts at /tmp or /private/tmp, however it is spelled.
 * TypeScript types are blanked first, keeping every position, so the line numbers hold.
 * @param {string} source @param {{ typescript: boolean }} options
 * @returns {{ line: number, text: string }[]} */
export function findFixedTempPaths(source, { typescript }) {
  const code = typescript ? stripTypeScriptTypes(source, { mode: 'strip' }) : source;
  const hits = [];
  for (const token of tokenize(code, { ecmaVersion: 'latest', sourceType: 'module', loc: true })) {
    let text;
    if (token.type === 'String') text = literalValue(token.value, false);
    else if (token.type === 'Template' && token.value.startsWith('`')) text = literalValue(token.value.replace(/(?:\$\{|`)$/, ''), true);
    else continue;
    if (/^\/(?:private\/)?tmp(?:\/|$)/.test(text)) hits.push({ line: /** @type {{ start: { line: number } }} */ (token.loc).start.line, text }); // loc: true sets it
  }
  return hits;
}
