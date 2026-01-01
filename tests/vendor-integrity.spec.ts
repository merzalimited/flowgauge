import { test, expect } from '@playwright/test';
import { readFileSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';

// SUPPLY-CHAIN GUARD. The libs + webfonts are inlined, so
// the browser never fetches them and can't integrity-check them. Instead the vendored bytes
// are pinned in vendor/vendor.lock.json and verified HERE. Two layers, each mutation-proven:
//   1. every vendored file hashes to its locked sha384 — corrupt a byte → red. The four LIB
//      hashes are the EXACT values the retired <script integrity="sha384-…"> tags carried, so
//      provenance is preserved, not invented.
//   2. the committed generated src pieces (01-fonts.html, 02-vendor-libs.html) are exactly what
//      the vendored bytes regenerate — a hand-edit to an inlined blob → red. Uses the SAME pure
//      renderers the generator uses, imported from scripts/vendor-sync.mjs.
//
// vendor-sync.mjs is ESM (.mjs); Playwright's transform can't STATICALLY import it (it would
// transpile to CJS → "exports is not defined"), so we load it via dynamic import() — Node
// resolves it natively as ESM.
const ROOT = path.resolve(__dirname, '..');
const VSYNC = '../scripts/vendor-sync.mjs';
const sha384 = (buf: Buffer) => 'sha384-' + createHash('sha384').update(buf).digest('base64');
const lock = JSON.parse(readFileSync(path.join(ROOT, 'vendor', 'vendor.lock.json'), 'utf8'));

test.describe('vendored third-party assets match the lock (supply-chain integrity)', () => {
  test('every vendored file hashes to its locked sha384', () => {
    const assets = [...lock.libs, ...lock.fonts];
    expect(assets.length, '4 libs + 6 fonts').toBe(10);
    for (const a of assets) {
      const p = path.join(ROOT, a.file);
      expect(existsSync(p), `missing vendored file ${a.file}`).toBe(true);
      expect(sha384(readFileSync(p)), `${a.file} bytes drifted from the lock`).toBe(a.sha384);
    }
  });

  test('every locked font is pinned to a build-time anchor (FONT_PINS)', async () => {
    // --refresh verifies each fetched woff2 against an
    // independent pin in vendor-sync.mjs (FONT_PINS) before vendoring, as it does the libs by
    // their sha384, so the fonts are not trust-on-first-use. Because the pin is independent of the
    // lock, a poisoned refresh can't move the anchor by also rewriting vendor.lock.json. Test 1
    // ties the lock to the vendored bytes; this ties the lock to the pin — so transitively the
    // pin guards the actual bytes. A Google reship that changes the bytes must update FONT_PINS
    // in the same commit or this goes red.
    const { FONT_PINS } = await import(VSYNC);
    for (const f of lock.fonts) {
      const key = `${f.family}::${f.subset}`;
      expect(FONT_PINS[key], `no FONT_PINS anchor for ${key}`).toBeTruthy();
      expect(f.sha384, `${key}: lock hash drifted from its FONT_PINS anchor`).toBe(FONT_PINS[key]);
    }
    // No stale pin without a locked font, and no locked font without a pin — keys match exactly.
    expect(Object.keys(FONT_PINS).sort(), 'FONT_PINS keys must match the locked fonts exactly')
      .toEqual(lock.fonts.map((f: any) => `${f.family}::${f.subset}`).sort());
  });

  test('every locked lib is pinned to a build-time anchor (LIB_PINS)', async () => {
    // Mirrors the FONT_PINS test above, closing the same gap for the 4 libs: today verify()
    // and this file only tied vendored bytes to vendor.lock.json, which is self-certifiable —
    // a commit that rewrites a vendored lib's bytes AND its sha384 in the lock passes every
    // gate. LIB_PINS is exported from vendor-sync.mjs's in-source LIBS manifest (checked at
    // --refresh fetch time), independent of the lock, so this ties the lock to the pin — a
    // poisoned lock can't move the anchor by also rewriting itself.
    const { LIB_PINS } = await import(VSYNC);
    for (const l of lock.libs) {
      expect(LIB_PINS[l.name], `no LIB_PINS anchor for ${l.name}`).toBeTruthy();
      expect(l.sha384, `${l.name}: lock hash drifted from its LIB_PINS anchor`).toBe(LIB_PINS[l.name]);
    }
    // No stale pin without a locked lib, and no locked lib without a pin — keys match exactly.
    expect(Object.keys(LIB_PINS).sort(), 'LIB_PINS keys must match the locked libs exactly')
      .toEqual(lock.libs.map((l: any) => l.name).sort());
  });

  // One row per shipped licence notice: its pinned hash, and for a bundled component the
  // label the notice carries under its parent package.
  for (const { name, file, sha256, label } of [
    {
      name: 'PapaParse',
      file: 'vendor/papaparse.LICENSE',
      sha256: '99aa68e4b42758b09828a46515f70369e5463458ab7a990189f641af2b8d9b4e',
    },
    {
      name: 'Chart.js',
      file: 'vendor/chart.js.LICENSE.md',
      sha256: '41a84aa2caba645f966a18d9c2056b73e6d3a81d80bc0046bc0011a2634d4cce',
    },
    {
      name: 'chartjs-adapter-date-fns',
      file: 'vendor/chartjs-adapter-date-fns.LICENSE.md',
      sha256: 'b4b8355c2cd2b18354980a0c6422181d7bd6e895d94ae88b3570e97c60eea03d',
    },
    // date-fns 2.19.0 provides its copyright and an MIT link; this notice pairs
    // that attribution with the full MIT terms.
    {
      name: 'date-fns',
      file: 'vendor/date-fns.LICENSE.md',
      sha256: '9d17f6682450d9f7e15104f911933a0e71d1c51793b30d77cd2efe66574e7eef',
      label: 'date-fns 2.19.0 (bundled in chartjs-adapter-date-fns)',
    },
    {
      name: '@kurkle/color',
      file: 'vendor/kurkle-color.LICENSE.md',
      sha256: '2859c50313bad2ba77b081410c477beaf92b60ca13a77a248d89859a6dd6ac81',
      label: '@kurkle/color 0.3.2 (bundled in Chart.js)',
    },
    {
      name: 'Fraunces',
      file: 'vendor/fonts/fraunces.OFL.txt',
      sha256: 'bdf4c22802eaf804f998195871c6b8938aac2ac14b2d78a8bd66a6f1eced833b',
    },
    {
      name: 'Inter Tight',
      file: 'vendor/fonts/inter-tight.OFL.txt',
      sha256: '50240ab035cf1b6b3307940235481d515c4b6de3ab1fa843dbe59e7892cb9d58',
    },
    {
      name: 'JetBrains Mono',
      file: 'vendor/fonts/jetbrains-mono.OFL.txt',
      sha256: 'b2fe5e8987594e9ffd1d2ca52a2f5d73eb8335243893c5d6254b5ad69269591d',
    },
  ]) {
    test(`${name} full licence notice ships in standalone and sidecar`, () => {
      const shell = ['src/shell/01-fonts.html', 'src/shell/02-vendor-libs.html']
        .map(file => readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
      const outputs = [
        { output: 'src/shell (01-fonts.html + 02-vendor-libs.html)', text: shell },
        { output: 'vendor/THIRD-PARTY-LICENSES.txt', text: readFileSync(path.join(ROOT, 'vendor/THIRD-PARTY-LICENSES.txt'), 'utf8') },
      ];

      const license = readFileSync(path.join(ROOT, file));
      expect(createHash('sha256').update(license).digest('hex'), `${name} licence differs from the recorded notice`)
        .toBe(sha256);
      const text = license.toString('utf8').trimEnd();
      const shipped = label ? `${label}\n\n${text}` : text;
      for (const output of outputs) {
        expect(output.text.includes(shipped), `${output.output} is missing ${name}'s full license${label ? ` under "${label}"` : ''}`).toBe(true);
      }
    });
  }

  test('Dexie full Apache license and notice ship in standalone and sidecar', () => {
    const outputs = ['src/shell/02-vendor-libs.html', 'vendor/THIRD-PARTY-LICENSES.txt']
      .map(file => ({ file, text: readFileSync(path.join(ROOT, file), 'utf8') }));
    // Check the shipped text before reading the source files it depends on.
    for (const { file, text } of outputs) {
      expect(text.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION'),
        `${file} is missing Dexie's Apache license terms`).toBe(true);
      expect(text.includes('Copyright (c) 2014-2017 David Fahlander'),
        `${file} is missing Dexie's NOTICE copyright`).toBe(true);
    }

    const license = readFileSync(path.join(ROOT, 'vendor/dexie.LICENSE'));
    const notice = readFileSync(path.join(ROOT, 'vendor/dexie.NOTICE'));
    expect(createHash('sha256').update(license).digest('hex'), 'Dexie LICENSE differs from the upstream package')
      .toBe('cb5e8e7e5f4a3988e1063c142c60dc2df75605f4c46515e776e3aca6df976e14');
    expect(createHash('sha256').update(notice).digest('hex'), 'Dexie NOTICE differs from the upstream package')
      .toBe('6176d2e8a3fd8a881828a1a27bbcc5a9e03a75f437ce3c4ddbedd94fdac475c1');

    const attribution = license.toString('utf8').trimEnd() + '\n\n' + notice.toString('utf8').trimEnd();
    for (const { file, text } of outputs) {
      expect(text.includes(attribution), `${file} is missing Dexie's complete LICENSE followed by NOTICE`).toBe(true);
    }
  });

  test('the committed src pieces regenerate exactly from the vendored bytes', async () => {
    const { renderFontsPiece, renderLibsPiece } = await import(VSYNC);
    const read = (rel: string) => readFileSync(path.join(ROOT, 'vendor', rel));
    const fonts = lock.fonts.map((f: any) => ({ family: f.family, subset: f.subset, weights: f.weights, urange: f.urange, file: f.file.replace(/^vendor\//, '') }));
    const libs = lock.libs.map((l: any) => ({ name: l.name, version: l.version, license: l.license, file: l.file.replace(/^vendor\//, '') }));
    expect(renderFontsPiece(fonts, read), 'src/shell/01-fonts.html drifted from vendor/').toBe(readFileSync(path.join(ROOT, 'src/shell/01-fonts.html'), 'utf8'));
    expect(renderLibsPiece(libs, read), 'src/shell/02-vendor-libs.html drifted from vendor/').toBe(readFileSync(path.join(ROOT, 'src/shell/02-vendor-libs.html'), 'utf8'));

    // A shipped library or font without a licence notice mapping is refused, never embedded blank.
    expect(() => renderLibsPiece([{ ...libs[0], name: 'unmapped' }], read)).toThrow(/Missing licence notice mapping for unmapped/);
    expect(() => renderFontsPiece([{ ...fonts[0], family: 'Unmapped Sans' }], read)).toThrow(/Missing licence notice mapping for Unmapped Sans/);
  });
});
