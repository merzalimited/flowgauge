import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The design-token sheet parser shared by scripts/lib/design-tokens.test.mjs and tests/design-tokens.spec.ts,
// so it exists once. Paths resolve from the working directory, the repository root for both suites. It lists the
// style files itself, not through scripts/build-concat.mjs, which Playwright's CommonJS loader cannot import;
// scripts/lib/design-tokens.test.mjs pins this list to the build's.

export const TOKEN_SELECTORS = [':root', '[data-theme="light"]', '[data-cvd="on"]', '[data-theme="light"][data-cvd="on"]'];

// The style files as the build orders them: plain name order (code-unit sort), as `style/NN-area.css`.
export function stylePieces() {
  return readdirSync(resolve('src/style')).filter((name) => name.endsWith('.css')).sort().map((name) => `style/${name}`);
}

// The page's stylesheet: the src/style files joined in the build's order, so a line number reported against
// it counts lines of that joined sheet.
export function readStyleSheet() {
  return stylePieces().map((rel) => readFileSync(resolve('src', rel), 'utf8')).join('');
}

// Parses the design-token sheet (the stylesheet, which carries :root) from source text. Comments,
// quoted strings and url() bodies are blanked to spaces so their contents are never scanned; blanking
// keeps every offset, so selectors and report text are read back from the comment-free source.
/** @typedef {{ selector: string, bodyStart: number, nested: boolean }} OpenBlock */
export function parseTokenSheet() {
  const source = readStyleSheet();
  /** @param {string} s */
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  const strings = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/;
  const uncommented = source.replace(new RegExp(`/\\*[\\s\\S]*?\\*/|${strings.source}`, 'g'),
    m => (m.startsWith('/*') ? blank(m) : m));
  const text = uncommented
    .replace(new RegExp(strings.source, 'g'), blank)
    .replace(/url\(([^)]*)\)/gi, (_, body) => `url(${blank(body)})`);
  /** @param {number} from @param {number} to */
  const readBack = (from, to) => uncommented.slice(from, to).replace(/\s+/g, ' ').trim();
  /** @param {number} offset */
  const lineAt = (offset) => source.slice(0, offset).split('\n').length;

  const tokenBlocks = [];
  const tokenNames = new Set();
  const declarations = [];
  /** @type {OpenBlock[]} */
  const stack = [];
  let preludeStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === ';') {
      preludeStart = i + 1;
    } else if (ch === '{') {
      if (stack.length) stack[stack.length - 1].nested = true;
      stack.push({ selector: readBack(preludeStart, i), bodyStart: i + 1, nested: false });
      preludeStart = i + 1;
    } else if (ch === '}') {
      const block = /** @type {OpenBlock} */ (stack.pop());
      preludeStart = i + 1;
      if (block.nested) continue;
      const decls = [];
      let offset = block.bodyStart;
      for (const part of text.slice(block.bodyStart, i).split(';')) {
        const colon = part.indexOf(':');
        if (colon !== -1) {
          const lead = part.length - part.trimStart().length;
          decls.push({
            line: lineAt(offset + lead),
            selector: block.selector,
            prop: part.slice(0, colon).trim().toLowerCase(),
            value: part.slice(colon + 1).trim(),
            raw: readBack(offset, offset + part.length),
            ruleStart: block.bodyStart,
          });
        }
        offset += part.length + 1;
      }
      const isTokenBlock = TOKEN_SELECTORS.includes(block.selector) && decls.every(d => d.prop.startsWith('--'));
      if (isTokenBlock) {
        tokenBlocks.push(block.selector);
        for (const d of decls) tokenNames.add(d.prop);
      } else declarations.push(...decls);
    }
  }
  return { tokenBlocks, tokenNames, declarations };
}
