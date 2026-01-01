// rust-licenses.test.mjs — mutation-proof unit tests for the Rust third-party
// notices staleness gate.
// Run: node --test scripts/lib/   (or `npm run test:scripts`)
//
// Guards the acceptance criterion that the gate goes RED when a Cargo
// dependency changes without the notices file being regenerated — case (b)
// below is that exact scenario: a synthetic lockfile grows a new
// `[[package]]` block after the notices header was already stamped.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, renderHeader, parseHeader, verify, verifyBundleResource, verifyLinuxTargetCoverage, crateCount, NOTICES_FILENAME } from './rust-licenses.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOCK_TEXT = '[[package]]\nname = "serde"\nversion = "1.0.0"\n';
const ABOUT_TOML_TEXT = 'accepted = ["MIT"]\ntargets = ["x86_64-unknown-linux-gnu"]\n';
const ABOUT_HBS_TEXT = '{{#each licenses}}{{name}}{{/each}}\n';
const INPUTS = { lockText: LOCK_TEXT, aboutTomlText: ABOUT_TOML_TEXT, aboutHbsText: ABOUT_HBS_TEXT };

// Stamps a header from the three generator inputs, as the refresh does.
const stamp = (crates, { lockText, aboutTomlText, aboutHbsText } = INPUTS) => renderHeader({
  lock: fingerprint(lockText),
  aboutToml: fingerprint(aboutTomlText),
  aboutHbs: fingerprint(aboutHbsText),
  crates,
});

// A realistic notices file is header + body; verify() cross-checks the header's
// stamped count against the crates the body actually attributes, so a fixture
// must carry a body or it is (correctly) inconsistent.
const BODY_1_CRATE = '\n== MIT License ==\nUsed by:\n  - fake-crate 1.0.0\n\nsome licence text\n';

test('verify: a notices file stamped from the CURRENT lockfile is in sync', () => {
  const problems = verify({ fileText: stamp(1) + BODY_1_CRATE, ...INPUTS });
  assert.deepEqual(problems, []);
});

// The lock fingerprint proves only that Cargo.lock hasn't moved. Attribution
// deleted from the BODY leaves the lock untouched, so the fingerprint still
// matches — without this check an under-attributed file ships. It must hold in
// verify() (not just in a unit test) because the release build runs the gate and
// NOT `npm run test:scripts`, and it builds the installer users get.
test('verify: a header count that disagrees with the body goes red, even with a matching lock fingerprint', () => {
  const problems = verify({ fileText: stamp(7) + BODY_1_CRATE, ...INPUTS }); // claims 7, body has 1
  assert.equal(problems.length, 1);
  assert.match(problems[0], /header claims 7 crates but the body attributes 1/);
  assert.match(problems[0], /licenses:rust:refresh/);
});

test('verify: a file whose body attributes NO crates is a problem, not a crash', () => {
  const problems = verify({ fileText: stamp(305) + '\n== MIT License ==\n(no crates listed)\n', ...INPUTS });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /attributes no crates at all/);
});

test('verify: a dependency added to the lockfile WITHOUT a refresh goes red', () => {
  // Stamp the header against the ORIGINAL lockfile, exactly like a committed
  // notices file would be, then simulate a `cargo add` that grew the lockfile
  // without anyone re-running the refresh: same header, DRIFTED lock text.
  const driftedLockText = LOCK_TEXT + '\n[[package]]\nname = "fake-crate"\nversion = "1.0.0"\n';

  const problems = verify({ fileText: stamp(1), ...INPUTS, lockText: driftedLockText });

  // Mutation proof: if verify stopped comparing fingerprints (e.g. returned []
  // unconditionally, or compared fingerprint(lockText) to itself instead of to
  // the header's stamped value), this would wrongly read as in-sync.
  assert.equal(problems.length, 1);
  assert.match(problems[0], /stale/i);
  assert.match(problems[0], /cargo-lock-sha256|fingerprint|sha256/i);
  assert.match(problems[0], /licenses:rust:refresh/);
  // The two fingerprints named in the problem must actually differ — proves
  // the assertion isn't comparing a value to itself.
  const wantFingerprint = fingerprint(driftedLockText);
  const staleFingerprint = fingerprint(LOCK_TEXT);
  assert.notEqual(wantFingerprint, staleFingerprint);
  assert.ok(problems[0].includes(staleFingerprint));
  assert.ok(problems[0].includes(wantFingerprint));
});

// cargo-about selects crates by about.toml's targets and renders them through
// about.hbs, so either input moving without a refresh can leave the body
// under-attributed while Cargo.lock is untouched.
test('verify: an about.toml edited WITHOUT a refresh goes red even with a matching lock and template', () => {
  const driftedToml = ABOUT_TOML_TEXT.replace(']\n', ', "aarch64-apple-darwin"]\n');
  assert.notEqual(driftedToml, ABOUT_TOML_TEXT);
  const problems = verify({ fileText: stamp(1) + BODY_1_CRATE, ...INPUTS, aboutTomlText: driftedToml });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /stale/);
  assert.match(problems[0], /src-tauri\/about\.toml/);
  assert.match(problems[0], /licenses:rust:refresh/);
  assert.ok(problems[0].includes(fingerprint(ABOUT_TOML_TEXT)));
  assert.ok(problems[0].includes(fingerprint(driftedToml)));
});

test('verify: an about.hbs edited WITHOUT a refresh goes red even with a matching lock and config', () => {
  const driftedHbs = ABOUT_HBS_TEXT + '{{! extra }}\n';
  const problems = verify({ fileText: stamp(1) + BODY_1_CRATE, ...INPUTS, aboutHbsText: driftedHbs });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /stale/);
  assert.match(problems[0], /src-tauri\/about\.hbs/);
  assert.match(problems[0], /licenses:rust:refresh/);
  assert.ok(problems[0].includes(fingerprint(ABOUT_HBS_TEXT)));
  assert.ok(problems[0].includes(fingerprint(driftedHbs)));
});

test('parseHeader: garbage, empty, or headerless input returns null, never throws', () => {
  assert.equal(parseHeader(''), null);
  assert.equal(parseHeader('not a notices file at all'), null);
  assert.equal(parseHeader('# crates: 5\n(no sha line)'), null);
  assert.equal(parseHeader('# cargo-lock-sha256: abc123\n(no crates line)'), null);
  assert.doesNotThrow(() => parseHeader(undefined));
  assert.doesNotThrow(() => parseHeader(null));
});

test('parseHeader: a header from before the generator config and template were pinned returns null', () => {
  assert.equal(parseHeader('# GENERATED by npm run licenses:rust:refresh — do not hand-edit.\n# cargo-lock-sha256: abc123\n# crates: 5\n'), null);
});

test('verify: a missing or empty notices file is a problem, not a crash or silent pass', () => {
  assert.equal(verify({ fileText: '', ...INPUTS }).length, 1);
  assert.equal(verify({ fileText: undefined, ...INPUTS }).length, 1);
  assert.equal(verify({ fileText: '   \n  ', ...INPUTS }).length, 1);
  assert.match(verify({ fileText: '', ...INPUTS })[0], /missing or empty/);
});

test('verify: a header-corrupted notices file is a problem naming the fix', () => {
  const problems = verify({ fileText: 'this file lost its header somehow', ...INPUTS });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /header/i);
  assert.match(problems[0], /licenses:rust:refresh/);
});

test('verify: the committed notices file is in sync with the committed Cargo.lock, about.toml and about.hbs (real-artifact drift check)', () => {
  // Mirrors concat-identity.test.mjs's real-artifact drift check: read both REAL committed
  // files from disk (no synthetic fixtures) and prove the notices file's stamped fingerprint
  // still matches Cargo.lock. Mutation-proof by construction — touching Cargo.lock without
  // re-running `npm run licenses:rust:refresh` turns this red.
  const fileText = readFileSync(path.join(ROOT, 'src-tauri', 'THIRD-PARTY-RUST-LICENSES.txt'), 'utf8');
  const lockText = readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.lock'), 'utf8');
  const aboutTomlText = readFileSync(path.join(ROOT, 'src-tauri', 'about.toml'), 'utf8');
  const aboutHbsText = readFileSync(path.join(ROOT, 'src-tauri', 'about.hbs'), 'utf8');
  assert.deepEqual(verify({ fileText, lockText, aboutTomlText, aboutHbsText }), []);
});

test('the committed notices file header count equals the number of unique crates the body actually attributes', () => {
  // The header's crateCount is a STORED value stamped at refresh time; this
  // recomputes from the BODY via the imported crateCount() — two independent
  // sources, so this catches the exact bug (header stamped 535 from the
  // Cargo.lock package count, while the body only ever attributed 305) and
  // still goes red if the header is hand-edited to a wrong number.
  const fileText = readFileSync(path.join(ROOT, 'src-tauri', 'THIRD-PARTY-RUST-LICENSES.txt'), 'utf8');
  const header = parseHeader(fileText);
  assert.ok(header, 'notices file must have a parseable header');

  assert.equal(header.crateCount, crateCount(fileText));
});

test('crateCount: a body with no attributed crate lines throws (fail-loud, never a silent 0)', () => {
  assert.throws(() => crateCount('Used by:\nnothing here matches the pattern\n'), /zero attributed crates/);
  assert.throws(() => crateCount(''), /zero attributed crates/);
});

test('crateCount: dedupes a multi-licensed crate listed under more than one licence group', () => {
  const body = [
    'MIT',
    '  - ring 0.17.0',
    '',
    'ISC',
    '  - ring 0.17.0',
    '  - brotli 3.4.0',
  ].join('\n');
  assert.equal(crateCount(body), 2);
});

test('verifyBundleResource: an in-sync tauri.conf.json (bundle.resources contains the notices filename) is []', () => {
  const tauriConfText = JSON.stringify({ bundle: { resources: [NOTICES_FILENAME] } });
  assert.deepEqual(verifyBundleResource({ tauriConfText, noticesFilename: NOTICES_FILENAME }), []);
});

test('verifyBundleResource: bundle.resources omitting the notices filename is exactly one actionable problem', () => {
  const tauriConfText = JSON.stringify({ bundle: { resources: ['some-other-file.txt'] } });
  const problems = verifyBundleResource({ tauriConfText, noticesFilename: NOTICES_FILENAME });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /bundle\.resources/);
  assert.match(problems[0], new RegExp(NOTICES_FILENAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('verifyBundleResource: malformed JSON or a missing bundle/resources key is a problem, never a throw', () => {
  assert.doesNotThrow(() => verifyBundleResource({ tauriConfText: '{ not valid json', noticesFilename: NOTICES_FILENAME }));
  assert.equal(verifyBundleResource({ tauriConfText: '{ not valid json', noticesFilename: NOTICES_FILENAME }).length, 1);
  assert.equal(verifyBundleResource({ tauriConfText: '{}', noticesFilename: NOTICES_FILENAME }).length, 1);
  assert.equal(verifyBundleResource({ tauriConfText: JSON.stringify({ bundle: {} }), noticesFilename: NOTICES_FILENAME }).length, 1);
});

test('verifyBundleResource: the real committed tauri.conf.json includes the notices filename (real-artifact drift check)', () => {
  const tauriConfText = readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8');
  assert.deepEqual(verifyBundleResource({ tauriConfText, noticesFilename: NOTICES_FILENAME }), []);
});

const ABOUT_NO_LINUX = 'accepted = ["MIT"]\ntargets = ["aarch64-apple-darwin", "x86_64-pc-windows-msvc"]\n';
const ABOUT_WITH_LINUX = 'accepted = ["MIT"]\ntargets = ["aarch64-apple-darwin", "x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu"]\n';
const confWithTargets = (targets) => JSON.stringify({ bundle: { targets } });

test('verifyLinuxTargetCoverage: the real committed tauri.conf.json and about.toml agree (real-artifact drift check)', () => {
  const tauriConfText = readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8');
  const aboutTomlText = readFileSync(path.join(ROOT, 'src-tauri', 'about.toml'), 'utf8');
  assert.deepEqual(verifyLinuxTargetCoverage({ tauriConfText, aboutTomlText }), []);
});

test('verifyLinuxTargetCoverage: a deb bundle with no Linux triple in about.toml targets is exactly one problem naming about.toml', () => {
  const problems = verifyLinuxTargetCoverage({ tauriConfText: confWithTargets(['deb']), aboutTomlText: ABOUT_NO_LINUX });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /about\.toml/);
});

test('verifyLinuxTargetCoverage: no Linux package bundled is [] even without a Linux triple', () => {
  assert.deepEqual(verifyLinuxTargetCoverage({ tauriConfText: confWithTargets(['app', 'dmg', 'nsis']), aboutTomlText: ABOUT_NO_LINUX }), []);
});

test('verifyLinuxTargetCoverage: targets "all" bundles Linux packages, so no Linux triple is exactly one problem', () => {
  assert.equal(verifyLinuxTargetCoverage({ tauriConfText: confWithTargets('all'), aboutTomlText: ABOUT_NO_LINUX }).length, 1);
});

test('verifyLinuxTargetCoverage: about.toml with no targets line while a Linux package is bundled is exactly one problem, never a throw', () => {
  const args = { tauriConfText: confWithTargets(['appimage']), aboutTomlText: 'accepted = ["MIT"]\n' };
  assert.doesNotThrow(() => verifyLinuxTargetCoverage(args));
  assert.equal(verifyLinuxTargetCoverage(args).length, 1);
});

test('verifyLinuxTargetCoverage: malformed tauri.conf.json is exactly one problem, never a throw', () => {
  const args = { tauriConfText: '{ not valid json', aboutTomlText: ABOUT_NO_LINUX };
  assert.doesNotThrow(() => verifyLinuxTargetCoverage(args));
  assert.equal(verifyLinuxTargetCoverage(args).length, 1);
});

test('verifyLinuxTargetCoverage: deb and appimage bundles with x86_64-unknown-linux-gnu in about.toml targets is []', () => {
  assert.deepEqual(verifyLinuxTargetCoverage({ tauriConfText: confWithTargets(['deb', 'appimage']), aboutTomlText: ABOUT_WITH_LINUX }), []);
});

test('verifyLinuxTargetCoverage: a Linux triple only inside a comment is not coverage', () => {
  const aboutTomlText = 'targets = [\n  "x86_64-apple-darwin", # x86_64-unknown-linux-gnu\n]\n';
  assert.equal(verifyLinuxTargetCoverage({ tauriConfText: confWithTargets(['deb']), aboutTomlText }).length, 1);
});

test('verifyLinuxTargetCoverage: an aarch64-only Linux triple is not coverage of the amd64 packages', () => {
  const aboutTomlText = 'targets = ["x86_64-apple-darwin", "aarch64-unknown-linux-gnu"]\n';
  assert.equal(verifyLinuxTargetCoverage({ tauriConfText: confWithTargets(['deb', 'appimage']), aboutTomlText }).length, 1);
});

test('renderHeader: carries the GENERATED banner + refresh command, mirroring vendor.lock.json', () => {
  const header = renderHeader({ lock: 'deadbeef', aboutToml: 'cafe01', aboutHbs: 'f00d02', crates: 3 });
  assert.match(header, /GENERATED/);
  assert.match(header, /licenses:rust:refresh/);
  assert.match(header, /# cargo-lock-sha256: deadbeef/);
  assert.match(header, /# about-toml-sha256: cafe01/);
  assert.match(header, /# about-hbs-sha256: f00d02/);
  assert.match(header, /# crates: 3/);
});

// flowgauge.exe statically links Microsoft's WebView2LoaderStatic.lib (from the
// Microsoft.Web.WebView2 SDK, through webview2-com-sys), and the SDK's licence
// requires binary distributions to reproduce its notice. cargo-about attributes
// webview2-com-sys under its own MIT licence only, so the notice is a static
// section of about.hbs; this reads the REAL generated file.
test('the committed notices file reproduces the Microsoft WebView2 SDK licence notice', () => {
  const fileText = readFileSync(path.join(ROOT, 'src-tauri', 'THIRD-PARTY-RUST-LICENSES.txt'), 'utf8');
  const sdkNotice = [
    'Copyright (C) Microsoft Corporation. All rights reserved.',
    '',
    'Redistribution and use in source and binary forms, with or without',
    'modification, are permitted provided that the following conditions are',
    'met:',
    '',
    '   * Redistributions of source code must retain the above copyright',
    'notice, this list of conditions and the following disclaimer.',
    '   * Redistributions in binary form must reproduce the above',
    'copyright notice, this list of conditions and the following disclaimer',
    'in the documentation and/or other materials provided with the',
    'distribution.',
    '   * The name of Microsoft Corporation, or the names of its contributors ',
    'may not be used to endorse or promote products derived from this',
    'software without specific prior written permission.',
    '',
    'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS',
    '"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT',
    'LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR',
    'A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT',
    'OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,',
    'SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT',
    'LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,',
    'DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY',
    'THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT',
    '(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE',
    'OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
  ].join('\n');
  assert.ok(fileText.includes('== Microsoft WebView2 SDK (Microsoft.Web.WebView2 1.0.3800.47) =='), 'heading naming the SDK and version');
  assert.ok(fileText.includes('WebView2LoaderStatic.lib'), 'names the statically linked loader the notice covers');
  assert.ok(fileText.includes(sdkNotice), 'the SDK copyright notice, conditions and disclaimer, verbatim');
});
