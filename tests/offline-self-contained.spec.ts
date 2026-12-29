import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import path from 'path';
import { Parser } from 'htmlparser2';
import { buildAllCharts, externalSubresources, INDEX_HTML, loadDashboard } from './_helpers';

// OFFLINE / SELF-CONTAINED GUARD. Flowgauge inlines its libraries and webfonts so the
// built index.html makes ZERO external network requests — it works offline / air-gapped
// and "nothing leaves the page" becomes auditable (open it in a network monitor: no
// outbound calls). No runtime-SRI guard applies: the libs are not
// fetched, so there is nothing for the browser to integrity-check. The supply-chain
// byte-check moved to scripts/lib/vendor-integrity.test.mjs (against vendor/ + vendor.lock.json).
//
// Three invariants, each mutation-proven:
//   1. no external subresource (<script src>/<link href>/<img src> → another host). Re-add a
//      CDN/font tag and the count goes nonzero → red. This IS the offline guarantee.
//   2. the four library globals + the date adapter are live after load — proves the
//      INLINED scripts execute (break an inlined lib → the global vanishes → red).
//      Migrated verbatim from the old sri-enforcement spec; only the delivery changed.
//   3. the webfonts are inlined as data: woff2 — drop a family and the @font-face count
//      falls below the 6 locked (3 families × latin/latin-ext) → red.
const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'index.html');
const FIXTURE = path.join(ROOT, 'fixtures', 'jira_demo_showcase.csv');

// The content of every Content-Security-Policy <meta>, in document order. All of them are returned
// because a browser enforces every policy meta, not just the first.
function contentSecurityPolicies(html: string): string[] {
  const found: string[] = [];
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name !== 'meta') return;
      if (attributes['http-equiv']?.toLowerCase() !== 'content-security-policy') return;
      if (attributes.content !== undefined) found.push(attributes.content);
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

test.describe('self-contained / offline (zero external requests)', () => {
  test('index.html declares no external subresource (script/link/img → another host)', () => {
    const html = readFileSync(INDEX_PATH, 'utf8');
    // Only browser-auto-loaded subresources gate offline page load: script src, link href
    // (stylesheet/icon/preload), img src. Anchor navigation and the sample fetch
    // require user action and do not affect the offline load.
    const external = externalSubresources(html);
    expect(external, `external subresources found: ${external.join(' | ')}`).toHaveLength(0);
  });

  test('the external-subresource reader flags every spelling of an external script/link/img and ignores anchors, data: and relative URLs', () => {
    const flagged = [
      '<script src="https://cdn.example/x.js"></script>',
      '<LINK REL=stylesheet HREF=https://fonts.example/a.css>',
      "<img src = 'http://img.example/a.png'>",
      '<script src="//cdn.example/x.js"></script>',
      '<img src="&#104;ttps://img.example/a.png">',
      '<script src=" https://cdn.example/x.js"></script>',
      '<script src="https://artifact.invalid/x.js"></script>',
      '<img src="\\\\evil.example\\x.png">',
      '<svg><script xlink:href="https://evil.example/x.js"></script></svg>',
      '<script>var a=1;</script/><script src="https://evil.example/x.js"></script>',
      '<title>t</title/><script src="https://evil.example/x.js"></script>',
      '<title/><script></title/><img src="https://evil.example/x.png"></script>',
      '<!-- never emit </script/> --><script>var a = 1;</script>',
    ];
    const notFlagged = [
      '<a href="https://flowgauge.app">site</a>',
      '<img src="data:image/png;base64,AAAA">',
      '<link rel="icon" href="favicon.png">',
      '<script>var inline = 1;</script>',
    ];
    for (const html of flagged) expect.soft(externalSubresources(html), `not flagged: ${html}`).toHaveLength(1);
    for (const html of notFlagged) expect.soft(externalSubresources(html), `wrongly flagged: ${html}`).toHaveLength(0);
  });

  test('the inlined libraries execute: Chart / Papa / Dexie + the date adapter are live', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const probe = await page.evaluate(() => {
      const C = (globalThis as any).Chart;
      // The adapter publishes NO global and Chart ships a stub that survives a missing
      // adapter, so a typeof check can't tell loaded from absent — probe it FUNCTIONALLY.
      let adapterFormat = 'no-adapter';
      try {
        const DateAdapter = C && C._adapters && C._adapters._date;
        if (DateAdapter) {
          const inst = new DateAdapter({});
          adapterFormat = (inst && typeof inst.format === 'function')
            ? String(inst.format(Date.UTC(2026, 0, 1), 'yyyy')) : 'no-format-fn';
        }
      } catch { adapterFormat = 'threw'; }
      return { Chart: typeof C, Papa: typeof (globalThis as any).Papa, Dexie: typeof (globalThis as any).Dexie, adapterFormat };
    });
    expect(probe.Chart, 'Chart.js global missing — inlined lib did not execute').toBe('function');
    expect(probe.Papa, 'PapaParse global missing — inlined lib did not execute').toBe('object');
    expect(probe.Dexie, 'Dexie global missing — inlined lib did not execute').toBe('function');
    expect(probe.adapterFormat, 'date adapter not functional — inlined lib did not execute').toBe('2026');
  });

  test('the webfonts are inlined as data: woff2 (no font fetch)', () => {
    const html = readFileSync(INDEX_PATH, 'utf8');
    const dataFontFaces = html.match(/@font-face\{[^}]*src:url\(data:font\/woff2;base64,/g) || [];
    // Fraunces, Inter Tight, JetBrains Mono × {latin, latin-ext} = 6 (see vendor.lock.json).
    expect(dataFontFaces.length, 'expected 6 inlined @font-face (3 families × latin/latin-ext)').toBeGreaterThanOrEqual(6);
  });
});

// CONTENT-SECURITY-POLICY. A defense-in-depth layer ON TOP of escapeHtml: the
// web artifact (app.flowgauge.app) had none, so a single future escaping miss would be working
// stored-XSS with no second line. Two invariants, each mutation-proven.
test.describe('Content-Security-Policy (defense-in-depth)', () => {
  test('the CSP meta carries exactly the expected directives, so any widened directive fails', () => {
    const html = readFileSync(INDEX_PATH, 'utf8');
    // The browser also enforces a second policy, which could block hosted measurement.
    const policies = contentSecurityPolicies(html);
    expect(policies, 'index.html must carry exactly one CSP meta').toHaveLength(1);
    const directives = policies[0].split(';').map((d) => d.trim()).filter((d) => d !== '');
    expect(directives, 'the CSP must hold exactly eight directives').toHaveLength(8);
    // A browser applies the first of a repeated directive, so a prepended duplicate would hide
    // behind the map below: the directive names must be unique too.
    const names = directives.map((d) => d.split(/\s+/)[0]);
    expect(new Set(names).size, 'a directive name repeats; the browser applies only the first').toBe(8);
    const sourcesByDirective = Object.fromEntries(directives.map((d) => {
      const [name, ...sources] = d.split(/\s+/);
      return [name, sources.join(' ')];
    }));
    // The hosted measurement endpoint is the sole cross-origin allowance.
    expect(sourcesByDirective).toEqual({
      'default-src': "'none'",
      'script-src': "'self' 'unsafe-inline'",
      'style-src': "'self' 'unsafe-inline'",
      'img-src': "'self' data:",
      'font-src': "'self' data:",
      'connect-src': "'self' https://flowgauge-events.zain-gulel.workers.dev",
      'base-uri': "'none'",
      'form-action': "'self'",
    });
  });

  test('the CSP reader finds the policy meta whatever its attribute order, case or quoting, and reports every one', () => {
    const cases: [string, string[]][] = [
      [`<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`, ["default-src 'none'"]],
      [`<meta content="default-src 'none'" http-equiv="Content-Security-Policy">`, ["default-src 'none'"]],
      [`<META HTTP-EQUIV=content-security-policy CONTENT="default-src 'none'">`, ["default-src 'none'"]],
      [`<meta http-equiv = "Content-Security-Policy" content = "default-src 'none'">`, ["default-src 'none'"]],
      [
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'"><meta http-equiv="Content-Security-Policy" content="connect-src 'none'">`,
        ["default-src 'none'", "connect-src 'none'"],
      ],
      ['<meta name="viewport" content="width=device-width">', []],
      ['<meta http-equiv="Content-Security-Policy">', []],
      [`<meta http-equiv=" Content-Security-Policy " content="default-src 'none'">`, []],
    ];
    for (const [html, expected] of cases) expect.soft(contentSecurityPolicies(html), `policies read from: ${html}`).toEqual(expected);
  });

  test('the app renders UNDER the policy: zero securitypolicyviolation events; libs still live', async ({ page }) => {
    // Collect any CSP violation the browser raises while the page loads + the app runs. A
    // too-strict directive (e.g. dropping a needed source) surfaces here even though the
    // static check above would still pass — this is the rung that proves the policy is
    // compatible with the real inline script / inline styles / data: fonts / canvas.
    await page.addInitScript(() => {
      (window as any).__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e: any) => {
        (window as any).__cspViolations.push(`${e.violatedDirective} :: ${e.blockedURI}`);
      });
    });
    await loadDashboard(page, FIXTURE);
    await buildAllCharts(page); // exercise canvas/chart rendering under the policy
    const r = await page.evaluate(() => ({
      violations: (window as any).__cspViolations as string[],
      Chart: typeof (globalThis as any).Chart,
      Papa: typeof (globalThis as any).Papa,
      Dexie: typeof (globalThis as any).Dexie,
    }));
    expect(r.violations, `CSP violations under enforcement: ${r.violations.join(' | ')}`).toEqual([]);
    // And the inlined libraries still executed under the policy (the script-src-too-strict trap).
    expect(r.Chart).toBe('function');
    expect(r.Papa).toBe('object');
    expect(r.Dexie).toBe('function');
    // Zero violations alone cannot tell an enforced policy from one the browser ignored (a
    // misplaced or misspelt meta), so fire one request the policy forbids and require its block.
    await page.evaluate(() => { new Image().src = 'https://blocked.invalid/x.png'; });
    await expect.poll(
      () => page.evaluate(() => (window as any).__cspViolations as string[]),
      { message: 'the policy did not block a forbidden image request — the browser is not enforcing it' },
    ).toEqual(['img-src :: https://blocked.invalid/x.png']);
  });
});

// RUNTIME ZERO-EGRESS. The static checks above prove
// no external TAG and a clean CSP, but neither proves that no code path FIRES a request during
// real use (a stray font re-fetch, a future telemetry line). "Nothing leaves the page" is the
// headline trust claim, so prove it by WATCHING the network across a full session and failing on
// the first egress.
//
// This earns its place ALONGSIDE the CSP tests, it doesn't restate them. CSP blocks a cross-origin
// request before it fires (so the securitypolicyviolation test owns that case), and the directive
// test owns connect-src changes. A runtime spy can catch a request to the usage events Worker
// that the meta policy permits but that must never fire offline.
test.describe('runtime zero-egress (network spy across a full session)', () => {
  // Allowed = strictly local: the artifact (file://), inlined data:/blob: payloads, and Chromium's
  // about:blank pre-navigation.
  const isAllowed = (url: string) =>
    url.startsWith('file://') || url.startsWith('data:') || url.startsWith('blob:') ||
    url === 'about:blank';

  test('a full session (upload, tabs, charts, filters, forecast) fires ZERO network requests', async ({ page }) => {
    const egress: string[] = [];
    // Register BEFORE goto so the main navigation + every subsequent request is seen.
    page.on('request', (req) => {
      const url = req.url();
      if (!isAllowed(url)) egress.push(`${req.method()} ${url}`);
    });

    await loadDashboard(page, FIXTURE);
    await buildAllCharts(page);

    // Exercise the paths most likely to (accidentally) reach the network.
    // Coach is in the loop because it is the one tab that CAN reach a provider: the AI
    // narration panel exists only on the desktop build, and this session proves the web
    // build neither renders it nor calls anything (src/script/07c-coach-ai.js).
    for (const tab of ['risk', 'forecast', 'coach', 'now']) {
      await page.locator(`.tab-strip button[data-tab="${tab}"]`).click();
      await buildAllCharts(page);
    }
    // Filters drawer open/close (a re-render path).
    await page.locator('#filtersToggle').click();
    await page.keyboard.press('Escape');

    expect(egress, `external requests fired: ${egress.join(' | ')}`).toEqual([]);
  });
});
