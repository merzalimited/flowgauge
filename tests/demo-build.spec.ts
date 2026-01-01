import { test, expect } from '@playwright/test';
import { Linter } from 'eslint';
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { externalSubresources, metaContents } from './_helpers';
import { Parser } from 'htmlparser2';

// Checks the public demo artifact that scripts/build-demo.mjs builds with
// scripts/minify-config.json: minified and self-contained.
//
// The build script checks HTML comments, source-map references, size and the copyright meta in
// its output, and fails the build so beforeAll below throws. This spec checks what that script
// does not: JavaScript comments, line breaks, our code's size, the API surface, the licence
// files and the self-contained contract.
//
// Why the source comes from git, not the working tree: CI's minified full-suite
// step (and the deploy job's smoke step) does `cp dist/index.html index.html` BEFORE running
// the suite, so during that run the working-tree index.html IS the minified artifact. Reading
// `git show HEAD:index.html` (the committed source) and building from THAT makes this spec
// correct regardless of working-tree state. (On a PR, CI checks out the merge commit, so
// SOURCE is the merge-result source — exactly what will ship — which is the right baseline.)

const root = process.cwd();
// The COMMITTED source, immune to the deploy's `cp dist/index.html → index.html` swap.
const SOURCE = execFileSync('git', ['show', 'HEAD:index.html'], {
  cwd: root,
  maxBuffer: 64 * 1024 * 1024,
}).toString();

// Serial so the build runs once in one worker; long timeout because minifying the ~825KB
// source with html-minifier-terser is far slower than a page test.
test.describe.configure({ mode: 'serial', timeout: 120_000 });

// Splits a built page into the HTML outside its inline <script> bodies and, per JavaScript body,
// the code left after removing every template-literal text span. Newlines inside template text
// are markup data the minifier must keep; a newline anywhere else is unminified output. A body
// the parser rejects fails loudly. Bodies whose type is not JavaScript (JSON, templates) are
// data, not code, and stay in the outside-script text so the same no-newline check covers them.
// htmlparser2 reports where each script element starts and ends, so a body is cut by offset.
function splitScriptsFromHtml(page: string): { html: string; code: string[] } {
  const isJs = (type: string | undefined) => {
    const lower = type?.toLowerCase();
    return !lower || lower === 'module' || lower === 'text/javascript';
  };
  const scripts: { start: number; end: number; body: string; js: boolean }[] = [];
  let open: { start: number; bodyStart: number; js: boolean } | undefined;
  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'script') open = { start: parser.startIndex, bodyStart: parser.endIndex + 1, js: isJs(attribs.type) };
    },
    onclosetag(name) {
      if (name !== 'script' || !open) return;
      scripts.push({ start: open.start, end: parser.endIndex + 1, body: page.slice(open.bodyStart, parser.startIndex), js: open.js });
      open = undefined;
    },
  });
  parser.parseComplete(page);
  const jsScripts = scripts.filter((script) => script.js);
  let html = '';
  let cursor = 0;
  for (const script of jsScripts) {
    html += page.slice(cursor, script.start) + '<script></script>';
    cursor = script.end;
  }
  html += page.slice(cursor);
  const code = jsScripts.map(({ body }) => {
    const ranges: [number, number][] = [];
    const messages = new Linter({ configType: 'flat' }).verify(body, [{
      languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
      plugins: { probe: { rules: { templates: { create: () => ({
        TemplateElement(node: { range: [number, number] }) { ranges.push(node.range); },
      }) } } } },
      rules: { 'probe/templates': 'error' },
    }]);
    const fatal = messages.filter((m) => m.fatal);
    expect(fatal, `inline script failed to parse: ${fatal.map((m) => `${m.line}:${m.column} ${m.message}`).join(' | ')}`).toHaveLength(0);
    return ranges.sort((a, b) => b[0] - a[0]).reduce((rest, [from, to]) => rest.slice(0, from) + rest.slice(to), body);
  });
  return { html, code };
}

test('metaContents reads a meta by name whatever its attribute order, case or quoting, and reports every one', () => {
  const notice = 'Copyright © 2026 Flowgauge. See LICENSE.';
  const cases: [string, string[]][] = [
    [`<meta name="copyright" content="${notice}">`, [notice]],
    [`<meta content="${notice}" name="copyright">`, [notice]],
    [`<META NAME=Copyright CONTENT='x'>`, ['x']],
    [`<meta name=copyright content="Flowgauge's notice">`, ["Flowgauge's notice"]],
    ['<meta name="copyrightNotice" content="x">', []],
    ['<meta name="copyright">', []],
    ['<meta name=" copyright " content="x">', []],
    ['<meta name="copyright" content="a"><meta name="copyright" content="b">', ['a', 'b']],
  ];
  for (const [html, expected] of cases) {
    expect.soft(metaContents(html, 'copyright'), html).toEqual(expected);
  }
});

test.describe('demo build — minified and self-contained', () => {
  let built: string;
  let out: string;

  test.beforeAll(() => {
    out = mkdtempSync(path.join(os.tmpdir(), 'fg-demo-build-'));
    // Build from the committed source (not the working tree, which the deploy may have
    // swapped for the minified artifact). The source file is named distinctly from the
    // build output so INFILE !== output. Throws — failing the suite — if one of the
    // build's own checks trips.
    const srcFile = path.join(out, 'source-index.html');
    writeFileSync(srcFile, SOURCE);
    execFileSync('node', ['scripts/build-demo.mjs'], {
      cwd: root,
      env: { ...process.env, INFILE: srcFile, OUTDIR: out },
      stdio: 'pipe',
    });
    built = readFileSync(path.join(out, 'index.html'), 'utf8');
  });

  test.afterAll(() => {
    if (out) rmSync(out, { recursive: true, force: true });
  });

  test('JS comments + the banner design-doc are stripped (format.comments:false)', () => {
    // These phrases live only in JS `//` banner comments — never in a UI string — so their
    // absence proves the minifier stripped JS comments. (HTML comments / source maps are
    // caught by build-demo.mjs's own guard, which fails the build before we get here.)
    for (const phrase of ['CSV PARSING', 'METRICS CALCULATIONS', 'single source of truth']) {
      expect(SOURCE).toContain(phrase);   // sanity: it IS in the source…
      expect(built).not.toContain(phrase); // …and stripped from the build
    }
  });

  test('the API surface the suite drives is preserved — top-level globals are NOT mangled', () => {
    for (const g of ['state', 'refresh', 'renderKPIs', 'normalizeRows',
                     'getCycleTime', 'monteCarloHowMany', 'effectiveStatusCategory']) {
      expect(built).toContain(g);
    }
  });

  test('the LICENSE ships next to the artifact (the in-app href resolves)', () => {
    for (const file of ['LICENSE', 'NOTICE']) {
      const shipped = readFileSync(path.join(out, file));
      const source = readFileSync(path.join(root, file));
      expect(shipped.equals(source), `${file} must match the source bytes`).toBe(true);
    }
  });

  test('the third-party notices ship next to the artifact, byte-identical to the vendored file', () => {
    // The Privacy & terms modal fetches THIRD-PARTY-LICENSES.txt, and the minified artifact
    // carries no inline licence banners, so the vendored notices must sit beside index.html.
    // (A missing vendored file fails the build outright.)
    const shipped = readFileSync(path.join(out, 'THIRD-PARTY-LICENSES.txt'));
    const vendored = readFileSync(path.join(root, 'vendor', 'THIRD-PARTY-LICENSES.txt'));
    expect(shipped.equals(vendored)).toBe(true);
  });

  test('the copyright ownership notice survives minification (meta tag, not a comment)', () => {
    // The build strips ALL comments — incl. the source © banner — so the ownership claim
    // must ride on a <meta> tag the minifier keeps.
    expect(metaContents(SOURCE, 'copyright'), 'the source must carry exactly one copyright <meta>').toHaveLength(1);
    // Scoped to the meta's content value, not the artifact: the privacy modal's terms clause
    // names the legal entity too, so an artifact-wide match passes with the meta emptied.
    // Holder-agnostic by design — brand chrome and the legal entity diverge by bucket.
    const copyright = metaContents(built, 'copyright');
    expect(copyright, 'copyright <meta> stripped, renamed or duplicated by minify').toHaveLength(1);
    expect(copyright[0]).toMatch(/Copyright © \d{4} .+see LICENSE/i);
    expect(copyright[0]).toMatch(/\(Apache-2\.0\)/);
  });

  test('the minified artifact stays self-contained (no external subresource, libs+fonts inlined)', () => {
    // The retired SRI-preservation check asserted the CDN <script integrity> tags survived
    // minify. There are none now; instead assert the OFFLINE contract survives minification:
    // no external subresource is introduced, and the inlined libs + webfonts carry through.
    const inSource = externalSubresources(SOURCE);
    expect(inSource, `source must declare no external subresource: ${inSource.join(' | ')}`).toHaveLength(0);
    const inBuilt = externalSubresources(built);
    expect(inBuilt, `minify must not introduce an external subresource: ${inBuilt.join(' | ')}`).toHaveLength(0);
    // Webfonts carried through as data: woff2 (3 families × latin/latin-ext = 6); the lib
    // globals are smoke-tested against dist in offline-self-contained.spec.ts.
    expect((built.match(/@font-face/g) || []).length, 'inlined @font-face dropped by minify').toBeGreaterThanOrEqual(6);
    expect(built, 'inlined woff2 data URI dropped by minify').toContain('data:font/woff2;base64,');
  });

  test('the artifact is genuinely minified — no line breaks outside template text, our code materially smaller', () => {
    // Tagged html`` templates keep their raw text, so the markup inside them keeps its line
    // breaks; every other line break would be unminified HTML or code.
    const { html, code } = splitScriptsFromHtml(built);
    // A failure quotes where the first stray break sits, not the whole body: its index and about
    // 80 characters around it, with newlines shown as \n.
    const excerpt = (text: string, at: number) => text.slice(Math.max(0, at - 40), at + 40).replace(/\n/g, '\\n');
    const htmlBreak = html.indexOf('\n');
    expect(htmlBreak, `line break in the HTML outside the inline scripts at index ${htmlBreak}: ${excerpt(html, htmlBreak)}`).toBe(-1);
    expect(code.length, 'the built page must carry inline JavaScript to check').toBeGreaterThan(0);
    code.forEach((js, i) => {
      const at = js.indexOf('\n');
      expect(at, `line break in inline script #${i} outside template text at index ${at}: ${excerpt(js, at)}`).toBe(-1);
    });
    // The inlined vendor assets (base64 woff2 + already-minified libs) are ~incompressible and
    // present in both source and build, so they cap the WHOLE-file ratio (~-29%). Measure the
    // COMPRESSIBLE remainder — our code + CSS + the ~250-banner design doc — by subtracting the
    // two generated vendor pieces from both sides; that part must still shrink hard under minify.
    const vendorLen = readFileSync(path.join(root, 'src/shell/01-fonts.html')).length
                    + readFileSync(path.join(root, 'src/shell/02-vendor-libs.html')).length;
    expect(built.length - vendorLen).toBeLessThan((SOURCE.length - vendorLen) * 0.65);  // ~-51% of our code
  });
});
