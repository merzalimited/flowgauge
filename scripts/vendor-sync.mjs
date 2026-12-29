#!/usr/bin/env node
/**
 * Vendor + inline the third-party libraries and webfonts so the built index.html
 * makes ZERO external network requests — it works fully offline / air-gapped, and
 * "nothing leaves the page" becomes literally auditable (open it in a network
 * monitor: no outbound calls). This REPLACES the old runtime SRI hardening: the
 * supply-chain integrity check is relocated here (verified at fetch time against
 * vendor/vendor.lock.json) and re-checked by scripts/lib/vendor-integrity.test.mjs.
 *
 * Two modes:
 *   node scripts/vendor-sync.mjs            # VERIFY: hash vendored bytes vs the lock +
 *                                           #   regenerate the src pieces in-memory and
 *                                           #   assert they match what's committed. Exit 1 on drift.
 *   node scripts/vendor-sync.mjs --refresh  # RE-FETCH from upstream, write vendor/ + the lock +
 *                                           #   the generated src pieces + THIRD-PARTY-LICENSES.txt.
 *
 * On a version bump (the analog of regenerating an SRI hash): edit the manifest below,
 * run with --refresh, then `npm run build` and commit index.html + src/shell/*.html +
 * vendor/ together. The drift-guard (concat-identity) + vendor-integrity keep them honest.
 *
 * NOT a bundler: build-concat.mjs stays a pure byte-concat. This script just produces
 * two committed source PIECES (an inline <style> of @font-face rules and an inline
 * <script> block of the libs) that concat slots into the head like any other piece.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const VFONTS = path.join(VENDOR, 'fonts');
const SHELL = path.join(ROOT, 'src', 'shell');
const LOCK_FILE = path.join(VENDOR, 'vendor.lock.json');
const FONTS_PIECE = path.join(SHELL, '01-fonts.html');
const LIBS_PIECE = path.join(SHELL, '02-vendor-libs.html');
const LICENSES_FILE = path.join(VENDOR, 'THIRD-PARTY-LICENSES.txt');
// Each package's notice files in vendor/. A `bundled` label names a component compiled
// into the package, so the shipped notice says which package and version it covers; update
// it with the package when a bump changes the bundled version.
const PACKAGE_NOTICES = new Map([
  ['papaparse', [{ file: 'papaparse.LICENSE' }]],
  ['chart.js', [{ file: 'chart.js.LICENSE.md' },
    { file: 'kurkle-color.LICENSE.md', bundled: '@kurkle/color 0.3.2 (bundled in Chart.js)' }]],
  ['chartjs-adapter-date-fns', [{ file: 'chartjs-adapter-date-fns.LICENSE.md' },
    { file: 'date-fns.LICENSE.md', bundled: 'date-fns 2.19.0 (bundled in chartjs-adapter-date-fns)' }]],
  ['dexie', [{ file: 'dexie.LICENSE' }, { file: 'dexie.NOTICE' }]],
]);
// Font families with a licence notice, in emit order (family → subset) for the pieces.
const FONT_NOTICES = new Map([
  ['Fraunces', 'fonts/fraunces.OFL.txt'],
  ['Inter Tight', 'fonts/inter-tight.OFL.txt'],
  ['JetBrains Mono', 'fonts/jetbrains-mono.OFL.txt'],
]);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ── Manifest ────────────────────────────────────────────────────────────────
// The 4 libs, pinned to independently verified sha384 values.
const LIBS = [
  { name: 'papaparse', version: '5.7.0', file: 'papaparse.min.js', global: 'Papa',
    url: 'https://cdn.jsdelivr.net/npm/papaparse@5.7.0/papaparse.min.js',
    sha384: 'sha384-Cac1u6+UwTX6dLDygwZYoxzTmqBikf22tn1qbNy+EVRSvn+FIh9oC/VRmAaL4Ih9', license: 'MIT' },
  { name: 'chart.js', version: '4.6.1', file: 'chart.umd.min.js', global: 'Chart',
    url: 'https://cdn.jsdelivr.net/npm/chart.js@4.6.1/dist/chart.umd.min.js',
    sha384: 'sha384-Emf5ZVIUiarAdhkgtqK+5/Z5qIvM6QoVrS+qAVtfyZVuD5lIHrac0me485+Antp0', license: 'MIT' },
  { name: 'chartjs-adapter-date-fns', version: '3.0.0', file: 'chartjs-adapter-date-fns.bundle.min.js', global: null,
    url: 'https://cdn.jsdelivr.net/npm/chartjs-adapter-date-fns@3.0.0/dist/chartjs-adapter-date-fns.bundle.min.js',
    sha384: 'sha384-cVMg8E3QFwTvGCDuK+ET4PD341jF3W8nO1auiXfuZNQkzbUUiBGLsIQUE+b1mxws', license: 'MIT' },
  { name: 'dexie', version: '4.4.7', file: 'dexie.min.js', global: 'Dexie',
    url: 'https://cdn.jsdelivr.net/npm/dexie@4.4.7/dist/dexie.min.js',
    sha384: 'sha384-FbvaV6FowjWBJPWGMA+t9JW6+e1uwJjMrXJzHzPzPLZHnCw8bjydTuKw1Gw3Of27', license: 'Apache-2.0' },
];

// Name→sha384 anchor, derived from LIBS — the libs' analog of FONT_PINS below (the libs
// always had this pin baked into LIBS itself; this just EXPORTS it so
// scripts/lib/vendor-integrity.test.mjs can tie vendor.lock.json's lib hashes to it independently
// of the lock, closing the same self-certification gap the fonts already close: a commit
// that rewrites a vendored lib's bytes AND its sha384 in the lock can no longer pass by
// only touching those two files — it would also have to touch this pin, in-source, here.
export const LIB_PINS = Object.fromEntries(LIBS.map((l) => [l.name, l.sha384]));

// The webfonts: the same css2 request the retired <link> made. Variable fonts, so one
// woff2 per (family, subset) covers every weight — we collapse Google's per-weight
// @font-face blocks into one ranged declaration and embed the file once. latin + latin-ext
// keep European-accented CSV data on-brand; other subsets degrade to the fallback stack.
const FONTS_CSS_URL = 'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,600;9..144,800&family=JetBrains+Mono:wght@400;500;700&family=Inter+Tight:wght@400;500;600;700&display=swap';
const KEEP_SUBSETS = ['latin', 'latin-ext'];

// Pinned woff2 hashes per `${family}::${subset}` — the build-time integrity ANCHOR for the
// fonts, the analog of each lib's `sha384` above (the fonts were trust-on-first-use before:
// --refresh recorded whatever bytes came back, so a MITM of fonts.gstatic.com during a refresh
// could self-certify). This map is INDEPENDENT of vendor.lock.json on purpose — a poisoned
// fetch can't move the anchor by also rewriting the lock. Google rotates its gstatic woff2
// URLs/bytes on a font update, so a legit reship makes --refresh fail loudly HERE: inspect the
// old→new hash, then update the pin in the SAME commit as the new vendor/ bytes + lock (exactly
// the workflow for a lib version bump). scripts/lib/vendor-integrity.test.mjs asserts every locked font
// matches its pin (and that there are no stale/missing pins).
/** @type {Record<string, string>} */
export const FONT_PINS = {
  'Fraunces::latin': 'sha384-A42qVkgk5SjD+8rMp8jk1KGOk4uLy6x8vIOJiwWPyKay9N0xdymM2bJ3Q7bhXFcy',
  'Fraunces::latin-ext': 'sha384-QMWscb6At1BeYGBq6IITo3qnpVVi6s4zdbjexayNg4ZkF4f61sdVdDEtW93kCDo5',
  'Inter Tight::latin': 'sha384-1awAbfg3cyG2szb+4gBJqdJj0/BX1RhW+FFXjmLIQM1G+dcNWDvY5QlCGiHFd9cM',
  'Inter Tight::latin-ext': 'sha384-MVFMUINPrfjUOOvCX/mLJgxXzytBS/lwjKR5nYlDtNVR/fj5WIjY/njup8PB8Uxe',
  'JetBrains Mono::latin': 'sha384-65ZACg0BrYSxrmYo3+1J56n+8OoKh+NBjQB0NKpmVDAqolMbkS4deR75LXMFGLgB',
  'JetBrains Mono::latin-ext': 'sha384-qxdW3hqK8ddm0Cr7HVcxLJ/SBAiUhTplD5WNTRkyCIEp/jH1gZL4CTk+uHu6uz6U',
};

/**
 * @typedef {{ family: string, subset: string, weights: number[], urange: string, file: string }} FontPiece
 * @typedef {FontPiece & { url: string, sha384: string }} LockedFont
 * @typedef {{ name: string, version: string, license: string, file: string }} LibPiece
 * @typedef {LibPiece & { url: string, sha384: string }} LockedLib
 * @typedef {{ libs: LockedLib[], fonts: LockedFont[] }} VendorLock
 * @typedef {{ subset: string, family: string, weight: number, url: string, urange: string }} FontBlock
 * @typedef {(rel: string) => Buffer} ReadVendor
 */

// ── Helpers ───────────────────────────────────────────────────────────────────
/** @param {Buffer} buf */
const sha384 = (buf) => 'sha384-' + createHash('sha384').update(buf).digest('base64');
/** @param {string} s */
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** @param {string} url */
async function fetchBuf(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`fetch ${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Parse Google's css2 response into [{subset, family, weight, url, urange}] blocks.
/** @param {string} css */
function parseFontCss(css) {
  const out = [];
  const re = /\/\*\s*([\w-]+)\s*\*\/\s*@font-face\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const subset = m[1];
    const body = m[2];
    const family = /font-family:\s*'([^']+)'/.exec(body)?.[1];
    const weight = Number(/font-weight:\s*([0-9]+)/.exec(body)?.[1]);
    const url = /src:\s*url\(([^)]+)\)/.exec(body)?.[1];
    const urange = /unicode-range:\s*([^;]+);/.exec(body)?.[1].trim();
    if (family && url && urange) out.push({ subset, family, weight, url, urange });
  }
  return out;
}

// Group parsed blocks → one entry per (family, subset): weight range + the (single,
// variable) woff2 url + unicode-range. Emitted in FONT_NOTICES order for stable output,
// independent of upstream CSS ordering.
/** @param {FontBlock[]} blocks */
function groupFonts(blocks) {
  const byKey = new Map();
  for (const b of blocks) {
    if (!KEEP_SUBSETS.includes(b.subset)) continue;
    const key = `${b.family}::${b.subset}`;
    if (!byKey.has(key)) byKey.set(key, { family: b.family, subset: b.subset, weights: new Set(), urls: new Set(), uranges: new Set() });
    const e = byKey.get(key);
    e.weights.add(b.weight); e.urls.add(b.url); e.uranges.add(b.urange);
  }
  const entries = [...byKey.values()].map((e) => {
    if (e.urls.size !== 1) throw new Error(`${e.family}/${e.subset}: expected 1 variable woff2, got ${e.urls.size}`);
    // One unicode-range per (family, subset): the renderer emits a single range, so all weights
    // sharing a subset MUST agree. Fail loudly if they ever diverge rather than silently keeping
    // only the first weight's range (which would drop glyphs for the heavier/lighter weights).
    if (e.uranges.size !== 1) throw new Error(`${e.family}/${e.subset}: expected 1 unicode-range across weights, got ${e.uranges.size}`);
    const weights = [...e.weights].sort((a, b) => a - b);
    return { family: e.family, subset: e.subset, weights, url: [...e.urls][0], urange: [...e.uranges][0],
             file: `fonts/${slug(e.family)}-${e.subset}.woff2` };
  });
  const order = [...FONT_NOTICES.keys()];
  entries.sort((a, b) => (order.indexOf(a.family) - order.indexOf(b.family)) ||
                          (KEEP_SUBSETS.indexOf(a.subset) - KEEP_SUBSETS.indexOf(b.subset)));
  return entries;
}

// ── Pure renderers (also imported by the test, to prove src pieces match vendor/) ──
/** @param {{ family: string }[]} fonts @param {ReadVendor} readVendor */
function renderFontNotices(fonts, readVendor) {
  const families = [...new Set(fonts.map((f) => f.family))];
  return families.map((family) => {
    const file = FONT_NOTICES.get(family);
    if (!file) throw new Error(`Missing licence notice mapping for ${family}`);
    return `== ${family} (SIL Open Font License 1.1) ==\n\n${readVendor(file).toString('utf8').trimEnd()}`;
  }).join('\n\n----------------------------------------\n\n');
}

/** @param {FontPiece[]} fonts @param {ReadVendor} readVendor */
export function renderFontsPiece(fonts, readVendor) {
  const lines = fonts.map((f) => {
    const b64 = readVendor(f.file).toString('base64');
    const wr = f.weights[0] === f.weights[f.weights.length - 1] ? `${f.weights[0]}` : `${f.weights[0]} ${f.weights[f.weights.length - 1]}`;
    return `@font-face{font-family:'${f.family}';font-style:normal;font-weight:${wr};font-display:swap;` +
           `src:url(data:font/woff2;base64,${b64}) format('woff2');unicode-range:${f.urange}}`;
  });
  return `<!--\n${renderFontNotices(fonts, readVendor)}\n-->\n` +
    '<style>\n' +
    '/* Vendored webfonts, inlined as woff2 so index.html makes ZERO external requests\n' +
    '   (offline / air-gapped). Variable fonts: one file per family+subset, weight range\n' +
    '   spans the requested weights. Regenerate: node scripts/vendor-sync.mjs --refresh —\n' +
    '   bytes pinned in vendor/vendor.lock.json. */\n' +
    lines.join('\n') + '\n</style>\n';
}

/** @param {string} name @param {ReadVendor} readVendor */
function packageNoticeText(name, readVendor) {
  const files = PACKAGE_NOTICES.get(name);
  if (!files) throw new Error(`Missing licence notice mapping for ${name}`);
  return files.map(({ file, bundled }) => {
    const text = readVendor(file).toString('utf8').trimEnd();
    return bundled ? `${bundled}\n\n${text}` : text;
  }).join('\n\n');
}

// Embed each package's complete licence notice.
/** @param {LibPiece[]} libs @param {ReadVendor} readVendor */
export function renderLibsPiece(libs, readVendor) {
  // eslint lints the JS inside index.html (eslint-plugin-html); minified third-party code
  // trips no-redeclare/no-self-assign etc. Wrap each block in a BOUNDED disable→enable so the
  // vendor bytes are exempt but our app script (a later, separate block) stays fully linted.
  const blocks = libs.map((l) => {
    const notice = packageNoticeText(l.name, readVendor);
    return `<!-- ${l.name}@${l.version} (${l.license}) -->\n` +
      `<!--\n${notice}\n-->\n` +
      `<script>/* eslint-disable */\n${readVendor(l.file).toString('utf8')}\n/* eslint-enable */</script>`;
  });
  return '<!-- Third-party libraries, inlined for offline self-containment (zero external\n' +
    '     requests). Bytes pinned + integrity-checked in vendor/vendor.lock.json (regen:\n' +
    '     node scripts/vendor-sync.mjs --refresh). Each lib keeps its own license banner;\n' +
    '     raw files + attribution live in vendor/ + vendor/THIRD-PARTY-LICENSES.txt. -->\n' +
    blocks.join('\n') + '\n';
}

// Read a vendored asset by its lock-relative path (e.g. "fonts/fraunces-latin.woff2").
/** @type {ReadVendor} */
const vendorReader = (rel) => readFileSync(path.join(VENDOR, rel));

// ── Modes ───────────────────────────────────────────────────────────────────
async function refresh() {
  mkdirSync(VFONTS, { recursive: true });

  // Libs: fetch, verify against the pinned sha384, vendor the raw bytes.
  const libLock = [];
  for (const l of LIBS) {
    const buf = await fetchBuf(l.url);
    const got = sha384(buf);
    if (got !== l.sha384) throw new Error(`${l.name}: sha384 mismatch — expected ${l.sha384}, got ${got}`);
    writeFileSync(path.join(VENDOR, l.file), buf);
    libLock.push({ name: l.name, version: l.version, file: `vendor/${l.file}`, url: l.url, sha384: l.sha384, license: l.license, global: l.global });
    console.log(`  lib  ${l.name}@${l.version}  ${buf.length} bytes  ✓ sha384`);
  }

  // Fonts: fetch css, group to one variable file per family+subset, vendor each woff2.
  const css = (await fetchBuf(FONTS_CSS_URL)).toString('utf8');
  const fonts = groupFonts(parseFontCss(css));
  const fontLock = [];
  for (const f of fonts) {
    const buf = await fetchBuf(f.url);
    // Verify against the pinned anchor BEFORE writing — the fonts' analog of the lib sha384
    // check above. The pin lives in FONT_PINS, independent of the lock, so a poisoned fetch
    // can't self-certify by also rewriting vendor.lock.json. A legit Google reship trips this:
    // inspect old→new, then update FONT_PINS in the SAME commit as the new bytes + lock.
    const key = `${f.family}::${f.subset}`;
    const got = sha384(buf);
    const pin = FONT_PINS[key];
    if (!pin) throw new Error(`font ${key}: no pinned sha384 in FONT_PINS — add the anchor before vendoring (mirrors a lib version bump)`);
    if (got !== pin) throw new Error(`font ${key}: sha384 mismatch — expected ${pin}, got ${got} (Google reshipped the woff2? inspect, then update FONT_PINS)`);
    writeFileSync(path.join(VENDOR, f.file), buf);
    fontLock.push({ family: f.family, subset: f.subset, weights: f.weights, file: `vendor/${f.file}`, url: f.url, sha384: got, urange: f.urange });
    console.log(`  font ${f.family}/${f.subset}  ${buf.length} bytes  weights=${f.weights.join(',')}  ✓ sha384`);
  }

  // Lock + generated src pieces + license file.
  const lock = {
    _comment: 'Integrity anchors for the inlined third-party assets (see scripts/vendor-sync.mjs). Verified by scripts/lib/vendor-integrity.test.mjs. Regenerate with `node scripts/vendor-sync.mjs --refresh`.',
    libs: libLock, fonts: fontLock,
  };
  writeFileSync(LOCK_FILE, JSON.stringify(lock, null, 2) + '\n');
  writeFileSync(FONTS_PIECE, renderFontsPiece(fonts, vendorReader));
  writeFileSync(LIBS_PIECE, renderLibsPiece(LIBS, vendorReader));
  writeLicenses(LIBS, fonts);

  console.log(`\nWrote vendor.lock.json, ${path.relative(ROOT, FONTS_PIECE)}, ${path.relative(ROOT, LIBS_PIECE)}, THIRD-PARTY-LICENSES.txt`);
  console.log('Next: npm run build  (regenerate index.html), then commit src/ + vendor/ + index.html together.');
}

// THIRD-PARTY-LICENSES.txt keeps complete package notices because the demo build
// strips inline comments.
/** @param {LockedLib[]} libEntries @param {{ family: string }[]} fonts */
function writeLicenses(libEntries, fonts) {
  const notices = libEntries.map((l) => {
    const notice = packageNoticeText(l.name, vendorReader);
    return `== ${l.name} ${l.version} (${l.license}) ==\n${l.url}\n\n${notice}`;
  });
  writeFileSync(LICENSES_FILE,
    'Third-party libraries and fonts inlined into Flowgauge (index.html). Each is distributed\n' +
    'under its own license, reproduced below.\n\n' +
    notices.join('\n\n----------------------------------------\n\n') +
    '\n\n----------------------------------------\n\n' + renderFontNotices(fonts, vendorReader) + '\n');
}

// Regenerate the src pieces + licenses from the EXISTING vendored bytes + lock — no network.
// Use after editing a renderer (e.g. the eslint-disable wrapper) so the diff stays deterministic.
function regen() {
  if (!existsSync(LOCK_FILE)) { console.error('vendor.lock.json missing — run with --refresh'); process.exit(1); }
  const lock = /** @type {VendorLock} */ (JSON.parse(readFileSync(LOCK_FILE, 'utf8')));
  /** @param {string} f */
  const bn = (f) => f.replace(/^vendor\//, '');
  const fonts = lock.fonts.map((f) => ({ family: f.family, subset: f.subset, weights: f.weights, urange: f.urange, file: bn(f.file) }));
  const libs = lock.libs.map((l) => ({ name: l.name, version: l.version, license: l.license, file: bn(l.file) }));
  writeFileSync(FONTS_PIECE, renderFontsPiece(fonts, vendorReader));
  writeFileSync(LIBS_PIECE, renderLibsPiece(libs, vendorReader));
  writeLicenses(lock.libs, fonts);
  console.log(`Regenerated ${path.relative(ROOT, FONTS_PIECE)} + ${path.relative(ROOT, LIBS_PIECE)} + licenses from vendor/ (no fetch). Next: npm run build.`);
}

function verify() {
  if (!existsSync(LOCK_FILE)) { console.error('vendor.lock.json missing — run with --refresh'); process.exit(1); }
  const lock = /** @type {VendorLock} */ (JSON.parse(readFileSync(LOCK_FILE, 'utf8')));
  const problems = [];

  // 1) Every vendored byte matches its locked sha384 (the relocated supply-chain check).
  for (const a of [...lock.libs, ...lock.fonts]) {
    const p = path.join(ROOT, a.file);
    if (!existsSync(p)) { problems.push(`missing vendored file ${a.file}`); continue; }
    const got = sha384(readFileSync(p));
    if (got !== a.sha384) problems.push(`${a.file}: sha384 mismatch (lock ${a.sha384}, got ${got})`);
  }
  // 2) The committed src pieces equal what the vendored bytes regenerate (no hand-edit drift).
  const fonts = lock.fonts.map((f) => ({ family: f.family, subset: f.subset, weights: f.weights, urange: f.urange, file: f.file.replace(/^vendor\//, '') }));
  const libs = lock.libs.map((l) => ({ name: l.name, version: l.version, license: l.license, file: l.file.replace(/^vendor\//, '') }));
  try {
    if (renderFontsPiece(fonts, vendorReader) !== readFileSync(FONTS_PIECE, 'utf8')) problems.push(`${path.relative(ROOT, FONTS_PIECE)} drifted from vendor/ — run --refresh`);
    if (renderLibsPiece(libs, vendorReader) !== readFileSync(LIBS_PIECE, 'utf8')) problems.push(`${path.relative(ROOT, LIBS_PIECE)} drifted from vendor/ — run --refresh`);
  } catch (e) { problems.push(String(/** @type {Error} */ (e).message || e)); }

  if (problems.length) { console.error('vendor-sync verify FAILED:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(`vendor-sync ok: ${lock.libs.length} libs + ${lock.fonts.length} fonts match the lock and the committed src pieces.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes('--refresh') ? refresh
    : process.argv.includes('--regen') ? regen
    : verify;
  Promise.resolve().then(mode).catch((e) => { console.error(e); process.exit(1); });
}
