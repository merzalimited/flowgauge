#!/usr/bin/env node
/**
 * Third-party notices for the Tauri desktop build's Rust crates.
 * Mirrors vendor-sync.mjs's two-mode shape, but the refresh mode shells out to
 * `cargo about` (config: src-tauri/about.toml + src-tauri/about.hbs) instead of
 * fetching over the network — the comparison logic itself lives in the pure,
 * unit-tested scripts/lib/rust-licenses.mjs (fingerprint/renderHeader/verify/
 * crateCount/verifyBundleResource/verifyLinuxTargetCoverage).
 *
 * Two modes:
 *   node scripts/rust-licenses.mjs            # VERIFY (CI gate): pure Node, no Rust
 *                                              #   tooling — checks the committed notices
 *                                              #   file's stamped fingerprints against the
 *                                              #   committed Cargo.lock, about.toml and
 *                                              #   about.hbs, and that
 *                                              #   tauri.conf.json's bundle.resources still
 *                                              #   binds it, and that a bundled Linux package
 *                                              #   has a Linux triple in about.toml's
 *                                              #   targets. Exit 1 on drift.
 *   node scripts/rust-licenses.mjs --refresh  # REGENERATE: run cargo-about, write the
 *                                              #   notices file, commit it with whichever of
 *                                              #   Cargo.lock/about.toml/about.hbs changed.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { fingerprint, renderHeader, verify, crateCount, verifyBundleResource, verifyLinuxTargetCoverage, NOTICES_FILENAME } from './lib/rust-licenses.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TAURI = path.join(ROOT, 'src-tauri');
const LOCK_FILE = path.join(TAURI, 'Cargo.lock');
const NOTICES_FILE = path.join(TAURI, NOTICES_FILENAME);
const TAURI_CONF_FILE = path.join(TAURI, 'tauri.conf.json');
const ABOUT_TOML_FILE = path.join(TAURI, 'about.toml');
const TEMPLATE = 'about.hbs';
const ABOUT_HBS_FILE = path.join(TAURI, TEMPLATE);

function readInputs() {
  return {
    lockText: readFileSync(LOCK_FILE, 'utf8'),
    aboutTomlText: readFileSync(ABOUT_TOML_FILE, 'utf8'),
    aboutHbsText: readFileSync(ABOUT_HBS_FILE, 'utf8'),
  };
}

function refresh() {
  const { lockText, aboutTomlText, aboutHbsText } = readInputs();
  const result = spawnSync('cargo', ['about', 'generate', TEMPLATE], { cwd: TAURI, encoding: 'utf8' });
  if (result.error) throw new Error(`cargo-about not runnable: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`cargo about generate failed (exit ${result.status}):\n${result.stderr}`);
  const body = result.stdout;
  if (!body || !body.trim()) throw new Error('cargo about generate produced empty output — refusing to write a partial notices file');

  const count = crateCount(body);
  const header = renderHeader({ lock: fingerprint(lockText), aboutToml: fingerprint(aboutTomlText), aboutHbs: fingerprint(aboutHbsText), crates: count });
  writeFileSync(NOTICES_FILE, header + body);
  console.log(`Wrote ${path.relative(ROOT, NOTICES_FILE)} (${count} crates). Next: commit it together with whichever of src-tauri/Cargo.lock, src-tauri/about.toml and src-tauri/about.hbs changed.`);
}

function check() {
  if (!existsSync(NOTICES_FILE)) { console.error(`${path.relative(ROOT, NOTICES_FILE)} missing — run with --refresh`); process.exit(1); }
  const fileText = readFileSync(NOTICES_FILE, 'utf8');
  const inputs = readInputs();
  const tauriConfText = readFileSync(TAURI_CONF_FILE, 'utf8');
  const problems = [
    ...verify({ fileText, ...inputs }),
    ...verifyBundleResource({ tauriConfText, noticesFilename: NOTICES_FILENAME }),
    ...verifyLinuxTargetCoverage({ tauriConfText, aboutTomlText: inputs.aboutTomlText }),
  ];
  if (problems.length) { console.error('rust-licenses verify FAILED:\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log(`rust-licenses ok: ${path.relative(ROOT, NOTICES_FILE)} matches the current Cargo.lock, about.toml and about.hbs.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes('--refresh') ? refresh : check;
  try { mode(); } catch (e) { console.error(/** @type {Error} */ (e).message || e); process.exit(1); }
}
