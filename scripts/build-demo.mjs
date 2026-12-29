#!/usr/bin/env node
/**
 * Build the public demo artifact: minified index.html → dist/index.html, to keep the download small.
 *
 * The minify config strips comments, collapses whitespace, shortens local names and folds
 * constants. Top-level names are kept because the Playwright suite uses them by name, and the
 * deploy runs that suite against THIS built artifact. The page makes no external requests, and
 * minifying must not introduce one. No source map ships, so a reference to one would be broken.
 *
 * After building, the output checks fail the build on an empty or unshrunk file, a surviving
 * HTML comment, a source-map reference or a missing copyright meta. JavaScript comments, line
 * breaks, size and the self-contained contract are checked by scripts/lib/demo-build.test.mjs.
 *
 * Usage:
 *   node scripts/build-demo.mjs            # → dist/index.html
 *   OUTDIR=_site node scripts/build-demo.mjs  # → _site/index.html
 *
 * To run the Playwright suite against the built artifact (requires the suite to already
 * pass against the source):
 *   node scripts/build-demo.mjs
 *   cp index.html index.html.orig && cp dist/index.html index.html
 *   npm test
 *   cp index.html.orig index.html && rm index.html.orig
 */

import { spawnSync } from 'child_process';
import { statSync, mkdirSync, readFileSync, copyFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// path.resolve (not path.join) so an absolute OUTDIR (e.g. /tmp/out) is honored
// as-is rather than silently rebased under the repo root.
const outDir = path.resolve(root, process.env.OUTDIR ?? 'dist');
mkdirSync(outDir, { recursive: true });

// INFILE lets a caller build from a source OTHER than the working-tree index.html
// (path.resolve honours an absolute path as-is). scripts/lib/demo-build.test.mjs uses this to
// build from the COMMITTED source, since the deploy cp's the minified artifact over
// index.html before running the suite — the working tree is not a reliable source there.
const input = process.env.INFILE ? path.resolve(root, process.env.INFILE) : path.join(root, 'index.html');
const output = path.join(outDir, 'index.html');
const configFile = path.join(__dirname, 'minify-config.json');

// Pinned version — also a devDependency in package.json so `npm ci` provides it locally
// (the build invokes this local binary directly, no network fetch). Bump all of: here,
// package.json, and the deploy job's comment, so CI and local stay in lock-step.
const MINIFIER = 'html-minifier-terser@7.2.0';

// Guard the local-resolution precondition: we invoke the node_modules copy directly, so an
// INSTALLED-but-drifted version would silently minify with the wrong tool. If the package is
// present, assert it matches the pin; if absent, the cli.js existence guard below fails loud.
const pinnedVersion = MINIFIER.split('@').pop();
try {
  const installed = JSON.parse(
    readFileSync(path.join(root, 'node_modules', 'html-minifier-terser', 'package.json'), 'utf8'),
  ).version;
  if (installed !== pinnedVersion) {
    console.error(
      `\nBuild FAILED: html-minifier-terser version drift — installed ${installed}, but ` +
      `build-demo.mjs pins ${pinnedVersion}. Sync the MINIFIER const, package.json, and the ` +
      `deploy job's comment so the local binary we invoke stays the pinned one.`,
    );
    process.exit(1);
  }
} catch (e) {
  if (/** @type {NodeJS.ErrnoException} */ (e)?.code !== 'ENOENT') throw e; // absent here → the cli.js existence guard below fails loud
}

// Read the input size BEFORE building: INFILE could point at a file the minifier then
// overwrites (e.g. INFILE and OUTDIR both at the same index.html), which would make a
// post-build statSync(input) read the minified size and false-trip the shrink guard.
const before = statSync(input).size;

console.log(`Building demo artifact…`);
console.log(`  input : ${input}`);
console.log(`  output: ${output}`);
console.log(`  tool  : node → ${MINIFIER} (local install)`);

// Invoke the minifier CLI directly under the Node binary, NOT via `npx`. On Windows the
// npx launcher is `npx.cmd`, and Node's post-CVE-2024-27980 hardening refuses to spawnSync
// a `.cmd`/`.bat` without `shell:true` → `EINVAL` — and THIS tester-build path runs on
// Windows, on the laptop's Windows machine or on windows-latest (the release build), so it IS
// exercised. Running `<node> cli.js …` sidesteps the `.cmd` launcher
// entirely, keeps `shell:false` so args (a repo root that may
// contain spaces) need no manual quoting, and enforces the "resolve the LOCAL install, never
// fetch" invariant the version guard above already assumes.
const minifierCli = path.join(root, 'node_modules', 'html-minifier-terser', 'cli.js');
if (!existsSync(minifierCli)) {
  console.error(
    `\nBuild FAILED: ${MINIFIER} is not installed (${minifierCli} missing) — run \`npm ci\` first. ` +
    `It is a pinned devDependency; the build invokes this LOCAL binary directly, never the network.`,
  );
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [minifierCli, '--config-file', configFile, input, '-o', output],
  { cwd: root, stdio: 'inherit' },
);

if (result.error) {
  console.error('spawnSync error:', result.error);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const after = statSync(output).size;

// A zero exit code only means the minifier didn't crash — not that it produced a
// usable file. Fail loudly if the output is empty or didn't actually shrink, so a
// silently-broken/pass-through build can't masquerade as success.
if (after === 0) {
  console.error(`\nBuild FAILED: ${output} is empty (0 bytes).`);
  process.exit(1);
}
if (after >= before) {
  console.error(
    `\nBuild FAILED: minified output (${after} bytes) is not smaller than the ` +
    `source (${before} bytes) — the minifier likely passed the file through untouched.`,
  );
  process.exit(1);
}

// Output verification. Only flag markers that are UNAMBIGUOUS in output — `<!--` (terser
// neutralises it inside JS strings, so a survivor is a real HTML comment) and
// `sourceMappingURL`. A bare `/*` is deliberately NOT checked: it legitimately appears inside
// JS/CSS string and regex literals, so scanning for it would false-fail the build on innocuous
// source copy; scripts/lib/demo-build.test.mjs checks that JavaScript comments are stripped.
const built = readFileSync(output, 'utf8');
const unminified = [];
if (built.includes('<!--')) unminified.push('an HTML comment (<!--)');
if (built.includes('sourceMappingURL')) unminified.push('a source-map reference');
if (unminified.length) {
  console.error(
    `\nBuild FAILED: the deploy artifact is not fully minified — found ` +
    `${unminified.join(', ')}. Check scripts/minify-config.json (removeComments / sourceMap).`,
  );
  process.exit(1);
}

// Positive ownership assertion (the counterpart of the output checks above): the build strips ALL
// comments — including the source © banner AND the libs' own /*! license */ banners — so the
// copyright claim must travel as DOM the minifier keeps. Fail if the machine-readable
// <meta name="copyright"> didn't survive, so a future minifier/config change can't silently
// ship the artifact with no ownership notice. (The visible footer © is locked separately by
// tests/page-footer.spec.ts; the meta survival is also asserted in scripts/lib/demo-build.test.mjs.)
if (!/name=["']?copyright["']?/i.test(built)) {
  console.error(
    `\nBuild FAILED: the deploy artifact is missing the copyright <meta> tag — the ownership ` +
    `notice must survive minification (it travels as DOM, not a comment). Check src/shell/00-head.html.`,
  );
  process.exit(1);
}

// Ship third-party attribution next to the artifact, in every build mode. The minified
// artifact strips the libs' inline /*! license */ banners (removeComments), so the
// MIT/Apache/OFL notices must travel out-of-band, and the Privacy & terms modal fetches this
// file into its licence view. vendor/THIRD-PARTY-LICENSES.txt is generated by vendor-sync.mjs
// and committed; src-tauri/build.rs stages the copy into the desktop bundle, so failing HERE
// gives a clear cause, not a cryptic Rust panic.
const licenseSrc = path.join(root, 'vendor', 'THIRD-PARTY-LICENSES.txt');
if (!existsSync(licenseSrc)) {
  console.error(
    `\nBuild FAILED: ${licenseSrc} is missing — the minified artifact strips the libraries' ` +
    `inline license banners, so the MIT/Apache/OFL attribution must travel with it, and the ` +
    `Privacy & terms modal reads this file. Run \`node scripts/vendor-sync.mjs\` to regenerate it.`,
  );
  process.exit(1);
}
copyFileSync(licenseSrc, path.join(outDir, 'THIRD-PARTY-LICENSES.txt'));
console.log(`  + THIRD-PARTY-LICENSES.txt (third-party attribution)`);

// Ship the LICENSE next to the artifact: the Privacy & terms modal fetches it
// (its <a href="LICENSE">) into the modal's own licence view on the hosted site and in the
// desktop release bundle, so the binding terms travel with the app rather than living only in
// the repo. A missing LICENSE would leave the licence view with nothing to fetch, so it's a
// real build error. Fail loudly, like the notices guard above.
const licenseFile = path.join(root, 'LICENSE');
if (!existsSync(licenseFile)) {
  console.error(
    `\nBuild FAILED: LICENSE not found at ${licenseFile} — the in-app "Terms of use" ` +
    `modal links to it via <a href="LICENSE">, so it must travel with the deploy artifact.`,
  );
  process.exit(1);
}
copyFileSync(licenseFile, path.join(outDir, 'LICENSE'));
console.log(`  + LICENSE (licence text)`);

copyFileSync(path.join(root, 'NOTICE'), path.join(outDir, 'NOTICE'));
console.log(`  + NOTICE (first-party attribution)`);

const pct = Math.round((1 - after / before) * 100);

console.log(`\nDone.`);
console.log(`  Before : ${(before / 1024).toFixed(1)} KB  (${before.toLocaleString()} bytes)`);
console.log(`  After  : ${(after / 1024).toFixed(1)} KB  (${after.toLocaleString()} bytes)`);
console.log(`  Savings: -${pct}%`);
