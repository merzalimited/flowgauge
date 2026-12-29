import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Linter } from 'eslint';
import { Parser } from 'htmlparser2';
import { externalSubresources, inlineEventHandlers, metaContents } from './artifact-html.mjs';

process.env.TZ = 'Europe/London';

// Checks the public demo artifact that scripts/build-demo.mjs builds with
// scripts/minify-config.json: minified and self-contained.
//
// The build script checks HTML comments, source-map references, size and the copyright meta in
// its output, and fails the build so before() below throws. This file checks what that script
// does not: JavaScript comments, line breaks, our code's size, the API surface, the licence
// files, the self-contained contract and inline event handlers.
//
// Why the source comes from git, not the working tree: a minified CI or deploy step does
// `cp dist/index.html index.html`, so the working-tree index.html can be the minified artifact.
// Reading `git show HEAD:index.html` (the committed source) and building from THAT keeps this
// file correct regardless of working-tree state. (On a PR, CI checks out the merge commit, so
// SOURCE is the merge-result source — exactly what will ship — which is the right baseline.)

const root = process.cwd();
// The COMMITTED source, immune to the deploy's `cp dist/index.html → index.html` swap.
const SOURCE = execFileSync('git', ['show', 'HEAD:index.html'], {
  cwd: root,
  maxBuffer: 64 * 1024 * 1024,
}).toString();

// Splits a built page into the HTML outside its inline <script> bodies and, per JavaScript body,
// the code left after removing every template-literal text span. Newlines inside template text
// are markup data the minifier must keep; a newline anywhere else is unminified output. A body
// the parser rejects fails loudly. Bodies whose type is not JavaScript (JSON, templates) are
// data, not code, and stay in the outside-script text so the same no-newline check covers them.
// htmlparser2 reports where each script element starts and ends, so a body is cut by offset.
function splitScriptsFromHtml(page) {
  const isJs = (type) => {
    const lower = type?.toLowerCase();
    return !lower || lower === 'module' || lower === 'text/javascript';
  };
  const scripts = [];
  let open;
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
    const ranges = [];
    const messages = new Linter({ configType: 'flat' }).verify(body, [{
      languageOptions: { ecmaVersion: 'latest', sourceType: 'script' },
      plugins: { probe: { rules: { templates: { create: () => ({
        TemplateElement(node) { ranges.push(node.range); },
      }) } } } },
      rules: { 'probe/templates': 'error' },
    }]);
    const fatal = messages.filter((m) => m.fatal);
    assert.equal(fatal.length, 0, `inline script failed to parse: ${fatal.map((m) => `${m.line}:${m.column} ${m.message}`).join(' | ')}`);
    return ranges.sort((a, b) => b[0] - a[0]).reduce((rest, [from, to]) => rest.slice(0, from) + rest.slice(to), body);
  });
  return { html, code };
}

test('metaContents reads a meta by name whatever its attribute order, case or quoting, and reports every one', () => {
  const notice = 'Copyright © 2026 Flowgauge. See LICENSE.';
  const cases = [
    [`<meta name="copyright" content="${notice}">`, [notice]],
    [`<meta content="${notice}" name="copyright">`, [notice]],
    [`<META NAME=Copyright CONTENT='x'>`, ['x']],
    [`<meta name=copyright content="Flowgauge's notice">`, ["Flowgauge's notice"]],
    ['<meta name="copyrightNotice" content="x">', []],
    ['<meta name="copyright">', []],
    ['<meta name=" copyright " content="x">', []],
    ['<meta name="copyright" content="a"><meta name="copyright" content="b">', ['a', 'b']],
  ];
  const failures = [];
  for (const [html, expected] of cases) {
    const actual = metaContents(html, 'copyright');
    if (!isDeepStrictEqual(actual, expected)) failures.push(`${html} read as ${JSON.stringify(actual)}`);
  }
  assert.deepEqual(failures, []);
});

describe('demo build — minified and self-contained', () => {
  let built;
  let out;

  before(() => {
    out = mkdtempSync(join(tmpdir(), 'fg-demo-build-'));
    // Build from the committed source (not the working tree, which the deploy may have
    // swapped for the minified artifact). The source file is named distinctly from the
    // build output so INFILE !== output. Throws — failing the suite — if one of the
    // build's own checks trips.
    const srcFile = join(out, 'source-index.html');
    writeFileSync(srcFile, SOURCE);
    execFileSync('node', ['scripts/build-demo.mjs'], {
      cwd: root,
      env: { ...process.env, INFILE: srcFile, OUTDIR: out },
      stdio: 'pipe',
    });
    built = readFileSync(join(out, 'index.html'), 'utf8');
  });

  after(() => {
    if (out) rmSync(out, { recursive: true, force: true });
  });

  test('JS comments + the banner design-doc are stripped (format.comments:false)', () => {
    // These phrases live only in JS `//` banner comments — never in a UI string — so their
    // absence proves the minifier stripped JS comments. (HTML comments / source maps are
    // caught by build-demo.mjs's own guard, which fails the build before we get here.)
    for (const phrase of ['CSV PARSING', 'METRICS CALCULATIONS', 'single source of truth']) {
      assert.ok(SOURCE.includes(phrase), `${phrase} is not in the source`); // sanity: it IS in the source…
      assert.ok(!built.includes(phrase), `${phrase} survived the build`);    // …and stripped from the build
    }
  });

  test('the API surface the suite drives is preserved — top-level globals are NOT mangled', () => {
    for (const g of ['state', 'refresh', 'renderKPIs', 'normalizeRows',
                     'getCycleTime', 'monteCarloHowMany', 'effectiveStatusCategory']) {
      assert.ok(built.includes(g), `${g} is not in the built page`);
    }
  });

  test('the LICENSE ships next to the artifact (the in-app href resolves)', () => {
    for (const file of ['LICENSE', 'NOTICE']) {
      const shipped = readFileSync(join(out, file));
      const source = readFileSync(join(root, file));
      assert.ok(shipped.equals(source), `${file} must match the source bytes`);
    }
  });

  test('the third-party notices ship next to the artifact, byte-identical to the vendored file', () => {
    // The Privacy & terms modal fetches THIRD-PARTY-LICENSES.txt, and the minified artifact
    // carries no inline licence banners, so the vendored notices must sit beside index.html.
    // (A missing vendored file fails the build outright.)
    const shipped = readFileSync(join(out, 'THIRD-PARTY-LICENSES.txt'));
    const vendored = readFileSync(join(root, 'vendor', 'THIRD-PARTY-LICENSES.txt'));
    assert.ok(shipped.equals(vendored), 'the shipped notices differ from the vendored file');
  });

  test('the copyright ownership notice survives minification (meta tag, not a comment)', () => {
    // The build strips ALL comments — incl. the source © banner — so the ownership claim
    // must ride on a <meta> tag the minifier keeps.
    assert.equal(metaContents(SOURCE, 'copyright').length, 1, 'the source must carry exactly one copyright <meta>');
    // Scoped to the meta's content value, not the artifact: the privacy modal's terms clause
    // names the legal entity too, so an artifact-wide match passes with the meta emptied.
    // Holder-agnostic by design — brand chrome and the legal entity diverge by bucket.
    const copyright = metaContents(built, 'copyright');
    assert.equal(copyright.length, 1, 'copyright <meta> stripped, renamed or duplicated by minify');
    assert.match(copyright[0], /Copyright © \d{4} .+see LICENSE/i);
    assert.match(copyright[0], /\(Apache-2\.0\)/);
  });

  test('the minified artifact stays self-contained (no external subresource, libs+fonts inlined)', () => {
    // The retired SRI-preservation check asserted the CDN <script integrity> tags survived
    // minify. There are none now; instead assert the OFFLINE contract survives minification:
    // no external subresource is introduced, and the inlined libs + webfonts carry through.
    const inSource = externalSubresources(SOURCE);
    assert.equal(inSource.length, 0, `source must declare no external subresource: ${inSource.join(' | ')}`);
    const inBuilt = externalSubresources(built);
    assert.equal(inBuilt.length, 0, `minify must not introduce an external subresource: ${inBuilt.join(' | ')}`);
    // Webfonts carried through as data: woff2 (3 families × latin/latin-ext = 6); the lib
    // globals are smoke-tested against dist in offline-self-contained.spec.ts.
    assert.ok((built.match(/@font-face/g) || []).length >= 6, 'inlined @font-face dropped by minify');
    assert.ok(built.includes('data:font/woff2;base64,'), 'inlined woff2 data URI dropped by minify');
  });

  test('the artifact is genuinely minified — no line breaks outside template text, our code materially smaller', () => {
    // Tagged html`` templates keep their raw text, so the markup inside them keeps its line
    // breaks; every other line break would be unminified HTML or code.
    const { html, code } = splitScriptsFromHtml(built);
    // A failure quotes where the first stray break sits, not the whole body: its index and about
    // 80 characters around it, with newlines shown as \n.
    const excerpt = (text, at) => text.slice(Math.max(0, at - 40), at + 40).replace(/\n/g, '\\n');
    const htmlBreak = html.indexOf('\n');
    assert.equal(htmlBreak, -1, `line break in the HTML outside the inline scripts at index ${htmlBreak}: ${excerpt(html, htmlBreak)}`);
    assert.ok(code.length > 0, 'the built page must carry inline JavaScript to check');
    code.forEach((js, i) => {
      const at = js.indexOf('\n');
      assert.equal(at, -1, `line break in inline script #${i} outside template text at index ${at}: ${excerpt(js, at)}`);
    });
    // The inlined vendor assets (base64 woff2 + already-minified libs) are ~incompressible and
    // present in both source and build, so they cap the WHOLE-file ratio (~-29%). Measure the
    // COMPRESSIBLE remainder — our code + CSS + the ~250-banner design doc — by subtracting the
    // two generated vendor pieces from both sides; that part must still shrink hard under minify.
    const vendorLen = readFileSync(join(root, 'src/shell/01-fonts.html')).length
                    + readFileSync(join(root, 'src/shell/02-vendor-libs.html')).length;
    const ours = built.length - vendorLen;
    const limit = (SOURCE.length - vendorLen) * 0.65;
    assert.ok(ours < limit, `our code is ${ours} in the build, limit ${limit}`);  // ~-51% of our code
  });

  // The desktop webview's Content Security Policy silently kills an inline handler, so the minified
  // page is held at zero as the committed source is in desktop-no-inline-handlers.test.mjs.
  test('the built page has zero inline on*= handler attributes', () => {
    const handlers = inlineEventHandlers(built);
    assert.deepEqual(handlers, [], `inline event-handler attribute(s) found in the built page:\n${handlers.join('\n')}`);
  });
});
