// Deterministic concat build: reassemble the single-file index.html from the
// committed source pieces under src/. NOT a bundler — no modules, no transforms.
// It byte-concatenates the pieces in the order derived below (zero glue bytes), which
// reproduces index.html exactly. The drift-guard test (scripts/lib/concat-identity.test.mjs)
// enforces concat(src) === committed index.html forever.
//
// Pipeline: src/ --(this)--> index.html --(scripts/build-demo.mjs)--> dist/index.html (minified, deploy only).
//
// WARNING: the src/ pieces are BYTE-SIGNIFICANT. Do NOT let an editor reformat them
// (Prettier-on-save, trailing-newline trimming, CRLF) — any byte change breaks the
// build and fails the drift-guard. Edit a section's behaviour, then run `npm run build`.
//
// Assembly order is the stated shell list plus the style and script files, each in plain name order (code-unit
// sort, so 01-live-connect.js comes before 01b-...). File names ARE the load order: it encodes
// the load-order contract (top-level consts keep their relative order; the bottom
// init/rehydration/tweaks IIFEs run after every function is defined), so renaming a file
// reorders the page. A misnamed or unexpected file under src/ fails the build naming it.
import { randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

const HEAD_PIECES = [
  'shell/00-head.html',            // DOCTYPE, head, meta/title, inlined favicon/app-icon data URIs
  'shell/01-fonts.html',           // GENERATED: inlined @font-face woff2 (vendor-sync.mjs) — zero external requests
  'shell/02-vendor-libs.html',     // GENERATED: inlined Chart.js/PapaParse/date-adapter/Dexie (vendor-sync.mjs)
  'shell/02a-style-open.html',     // <style> open tag; the style files follow
];
const SHELL_PIECE = 'shell/03-shell.html'; // </style>, </head>, <body>, static HTML, <script> open tag
const FOOT_PIECE = 'shell/99-foot.html'; // </script></body></html>
const STYLE_NAME = /^\d{2}[a-z]?-[a-z0-9]+(?:-[a-z0-9]+)*\.css$/;
const SCRIPT_NAME = /^\d{2}[a-z]?-[a-z0-9]+(?:-[a-z0-9]+)*\.js$/;

// Pure: the ordered piece list for a src/ tree, derived from its own files. Throws one Error
// naming every path that is not part of the page, so a typo never silently drops code.
/** @param {string} srcDir */
export function piecesIn(srcDir) {
  const stated = [...HEAD_PIECES, SHELL_PIECE, FOOT_PIECE];
  /** @param {string} dir */
  const entriesOf = (dir) => readdirSync(path.join(srcDir, dir), { withFileTypes: true });
  const problems = [];

  for (const name of readdirSync(srcDir)) {
    if (name !== 'script' && name !== 'shell' && name !== 'style') problems.push(`${name} is not a page source folder`);
  }

  const styles = [];
  for (const entry of entriesOf('style')) {
    if (entry.isFile() && STYLE_NAME.test(entry.name)) styles.push(`style/${entry.name}`);
    else problems.push(`style/${entry.name} is not named NN[a-z]-words.css`);
  }

  const scripts = [];
  for (const entry of entriesOf('script')) {
    if (entry.isFile() && SCRIPT_NAME.test(entry.name)) scripts.push(`script/${entry.name}`);
    else problems.push(`script/${entry.name} is not named NN[a-z]-words.js`);
  }

  const shell = entriesOf('shell');
  for (const entry of shell) {
    if (!stated.includes(`shell/${entry.name}`)) problems.push(`shell/${entry.name} is not a stated shell piece`);
  }
  for (const rel of stated) {
    if (!shell.some((entry) => entry.isFile() && `shell/${entry.name}` === rel)) problems.push(`${rel} is missing`);
  }

  if (problems.length) {
    throw new Error(`src/ cannot be assembled into the page: ${problems.join('; ')}`);
  }
  return [...HEAD_PIECES, ...styles.sort(), SHELL_PIECE, ...scripts.sort(), FOOT_PIECE];
}

export const PIECES = piecesIn(SRC);

// Pure: read the pieces and return the assembled artifact as a Buffer (byte-exact,
// no encoding round-trip, no separators). Exported so the drift-guard can compare it.
// Any other src/ (the pre-commit hook's staged snapshot) derives its own list.
/** @param {string} srcDir */
const piecesFor = (srcDir) => (srcDir === SRC ? PIECES : piecesIn(srcDir));
export function concatBytes(srcDir = SRC, pieces = piecesFor(srcDir)) {
  return Buffer.concat(pieces.map((rel) => readFileSync(path.join(srcDir, rel))));
}

// CLI: regenerate index.html (or $OUTFILE) from src/ (or $SRCDIR).
// realpathSync on argv[1]: import.meta.url is always canonical, but an ABSOLUTE
// argv[1] is not resolved through symlinks the same way — mktemp -d on macOS hands back
// a /var/folders/... path that is itself a symlink to /private/var/folders/..., so the
// pre-commit hook's staged-tree build (which runs this file from a mktemp dir) failed
// this check silently and wrote nothing. realpathSync makes both sides canonical.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // path.resolve (NOT path.join) so an absolute OUTFILE/SRCDIR is honored as-is rather
  // than silently rebased under the repo root — the drift-guard + pre-commit hook pass
  // absolute mkdtemp paths. $SRCDIR lets the hook build from a snapshot of the STAGED
  // src/, so its check is index-vs-index rather than working-tree-vs-index.
  const out = path.resolve(ROOT, process.env.OUTFILE ?? 'index.html');
  const srcDir = process.env.SRCDIR ? path.resolve(ROOT, process.env.SRCDIR) : SRC;
  const pieces = piecesFor(srcDir);
  const bytes = concatBytes(srcDir, pieces);
  const existing = lstatSync(out, { throwIfNoEntry: false });
  const mode = existing?.isFile() ? existing.mode & 0o777 : undefined;
  const temp = path.join(path.dirname(out), `.flowgauge-${randomUUID()}.tmp`);

  // Keep existing readers on the previous file until the complete replacement is ready.
  const fd = openSync(temp, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      if (mode !== undefined) fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, out);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  console.log(`built ${path.relative(ROOT, out)} from ${pieces.length} pieces`);
}
