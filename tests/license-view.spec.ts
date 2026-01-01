import { test, expect, Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { stubDesktopRuntime } from './_helpers';

// The LICENSE link in Privacy & terms opens the licence inside the modal on the desktop and
// hosted web builds, instead of navigating away: a Tauri window has no back button, and the
// desktop webview decoded charset-less text/plain as Latin-1 ("Flowgauge™" became
// "Flowgaugeâ„¢"). The desktop test serves a synthetic UTF-8 suffix without a charset. The
// double-clicked file:// build keeps the native link (page-footer.spec.ts pins it).

const ROOT = path.resolve(__dirname, '..');
const ORIGIN = 'http://flow-license.test';
const LICENSE_TEXT = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
const NOTICES_PATH = path.join(ROOT, 'vendor', 'THIRD-PARTY-LICENSES.txt');
const NOTICES_TEXT = fs.readFileSync(NOTICES_PATH, 'utf8');
const NOTICES_URL = `${ORIGIN}/THIRD-PARTY-LICENSES.txt`;

async function serve(page: Page, licenseStatus = 200, noticesStatus = 200) {
  await page.route(`${ORIGIN}/**`, route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(ROOT, 'index.html')) });
    }
    if (pathname === '/LICENSE' && licenseStatus === 200) {
      return route.fulfill({ status: 200, contentType: 'text/plain', body: fs.readFileSync(path.join(ROOT, 'LICENSE')) });
    }
    if (pathname === '/THIRD-PARTY-LICENSES.txt' && noticesStatus === 200) {
      return route.fulfill({ status: 200, contentType: 'text/plain', body: fs.readFileSync(NOTICES_PATH) });
    }
    return route.fulfill({ status: 404, body: 'not found' });
  });
}

async function openTerms(page: Page) {
  await page.goto(`${ORIGIN}/`, { waitUntil: 'load' });
  const requests: string[] = [];
  page.on('request', req => requests.push(req.url()));
  await page.locator('button#privacyLink').click();
  await expect(page.locator('#privacyModal')).toBeVisible();
  return requests;
}

const termsBody = (page: Page) => page.locator('#privacyModal .privacy-modal-body:not(#licenseView)');

// The modal's rendered focusable controls, read from the live DOM: a control inside a
// [hidden] container has no client rects and can never take focus.
async function renderedFocusables(page: Page): Promise<string[]> {
  return page.locator('#privacyModal').evaluate(modal => {
    const sel = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
    modal.querySelectorAll<HTMLElement>('[data-wrap-probe]').forEach(el => delete el.dataset.wrapProbe);
    return [...modal.querySelectorAll<HTMLElement>(sel)]
      .filter(el => el.getClientRects().length > 0)
      .map((el, i) => { el.dataset.wrapProbe = String(i); return String(i); });
  });
}

// Flags the page once the licence body has been read and the code awaiting it has run: the
// timeout queues behind the continuation of `await res.text()`, so no sleep is needed.
async function flagLicenceSettled(page: Page) {
  await page.evaluate(() => {
    const read = Response.prototype.text;
    Response.prototype.text = function () {
      const body = read.call(this);
      body.then(() => setTimeout(() => { (window as any).__licenceSettled = true; }));
      return body;
    };
  });
}

async function holdLicence(page: Page) {
  let requested!: () => void;
  const licenseRequested = new Promise<void>(resolve => { requested = resolve; });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${ORIGIN}/LICENSE`, async route => {
    requested();
    await released;
    await route.fulfill({ status: 200, contentType: 'text/plain', body: LICENSE_TEXT });
  });
  return { licenseRequested, release };
}

async function expectFocusWrap(page: Page, first: string, last: string) {
  const probe = (i: string) => page.locator(`#privacyModal [data-wrap-probe="${i}"]`);
  await probe(last).focus();
  await page.keyboard.press('Tab');
  await expect(probe(first)).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(probe(last)).toBeFocused();
}

test.describe('Licence view inside Privacy & terms', () => {
  test('desktop: the licence opens in place with its symbols intact and Escape returns to the terms', async ({ page }) => {
    await stubDesktopRuntime(page);
    await serve(page);
    const syntheticLicence = `${LICENSE_TEXT}\nFlowgauge™\n`;
    await page.route(`${ORIGIN}/LICENSE`, route => route.fulfill({
      status: 200, contentType: 'text/plain', body: Buffer.from(syntheticLicence, 'utf8'),
    }));
    const requests = await openTerms(page);
    const url = page.url();

    await expect(page.locator('#noticesLink')).toHaveCount(0);
    await page.locator('button#licenseLink').click();
    const view = page.locator('#licenseView');
    await expect(view).toBeVisible();
    await expect(termsBody(page)).toBeHidden();
    const text = page.locator('#licenseText');
    await expect(text).toContainText('Flowgauge™');
    await expect(text).not.toContainText('â„¢');
    expect(await text.textContent()).toBe(syntheticLicence);
    expect(page.url()).toBe(url);
    await expect(page.locator('#licenseBack')).toBeFocused();
    expect(requests).toEqual([`${ORIGIN}/LICENSE`]);

    await page.keyboard.press('Escape');
    await expect(view).toBeHidden();
    await expect(termsBody(page)).toBeVisible();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(page.locator('#licenseLink')).toBeFocused();
  });

  test('web: the LICENSE link opens in place and Back to terms returns', async ({ page }) => {
    await serve(page);
    await openTerms(page);
    const url = page.url();

    await page.locator('a#licenseLink[href="LICENSE"]').click();
    const view = page.locator('#licenseView');
    await expect(view).toBeVisible();
    await expect(termsBody(page)).toBeHidden();
    const text = page.locator('#licenseText');
    await expect(text).toContainText('Apache License');
    await expect(text).toContainText('Version 2.0, January 2004');
    expect(await text.textContent()).toBe(LICENSE_TEXT);
    expect(page.url()).toBe(url);

    await page.locator('#licenseBack').click();
    await expect(view).toBeHidden();
    await expect(termsBody(page)).toBeVisible();
    await expect(page.locator('#licenseLink')).toBeFocused();
  });

  test('closing the modal from the licence view reopens it on the terms', async ({ page }) => {
    await serve(page);
    await openTerms(page);
    await page.locator('a#licenseLink').click();
    await expect(page.locator('#licenseView')).toBeVisible();
    await page.locator('#privacyClose').click();
    await expect(page.locator('#privacyModal')).toBeHidden();

    await page.locator('button#privacyLink').click();
    await expect(termsBody(page)).toBeVisible();
    await expect(page.locator('#licenseView')).toBeHidden();
  });

  test('a licence fetch that finishes after the modal closed does not reveal the licence view', async ({ page }) => {
    await serve(page);
    const { licenseRequested, release } = await holdLicence(page);
    await openTerms(page);
    await flagLicenceSettled(page);

    await page.locator('a#licenseLink').click();
    await licenseRequested;
    await page.keyboard.press('Escape');
    await expect(page.locator('#privacyModal')).toBeHidden();

    release();
    await page.waitForFunction(() => (window as any).__licenceSettled);

    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(termsBody(page)).toBeVisible();
    await expect(page.locator('#licenseView')).toBeHidden();
  });

  test('a licence fetch from an earlier opening does not reveal the licence view after the modal is reopened', async ({ page }) => {
    await serve(page);
    const { licenseRequested, release } = await holdLicence(page);
    await openTerms(page);
    await flagLicenceSettled(page);

    await page.locator('a#licenseLink').click();
    await licenseRequested;
    await page.keyboard.press('Escape');
    await expect(page.locator('#privacyModal')).toBeHidden();
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();

    release();
    await page.waitForFunction(() => (window as any).__licenceSettled);

    await expect(termsBody(page)).toBeVisible();
    await expect(page.locator('#licenseView')).toBeHidden();
    await expect(page.locator('#licenseBack')).not.toBeFocused();
  });

  test('Tab and Shift+Tab wrap inside the modal over the rendered controls, on the terms and on the licence', async ({ page }) => {
    await serve(page);
    await openTerms(page);

    const terms = await renderedFocusables(page);
    expect(terms.length).toBeGreaterThan(1);
    const termsLast = page.locator(`#privacyModal [data-wrap-probe="${terms[terms.length - 1]}"]`);
    await expect(termsLast).not.toHaveId('licenseBack');
    await expectFocusWrap(page, terms[0], terms[terms.length - 1]);

    await page.locator('a#licenseLink').click();
    await expect(page.locator('#licenseView')).toBeVisible();
    const licence = await renderedFocusables(page);
    expect(licence.length).toBeGreaterThan(1);
    await expect(page.locator(`#privacyModal [data-wrap-probe="${licence[licence.length - 1]}"]`)).toHaveId('licenseBack');
    await expectFocusWrap(page, licence[0], licence[licence.length - 1]);
  });

  test('web: the third-party notices open in place with their symbols intact, and Back to terms and Escape return to their control', async ({ page }) => {
    const payload = `${NOTICES_TEXT}\n\u2014\n`;
    await serve(page);
    await page.route(NOTICES_URL, route => route.fulfill({ status: 200, contentType: 'text/plain', body: Buffer.from(payload, 'utf8') }));
    const requests = await openTerms(page);
    const url = page.url();
    const link = page.locator('button#noticesLink');
    const view = page.locator('#licenseView');
    const text = page.locator('#licenseText');

    await link.click();
    await expect(view).toBeVisible();
    await expect(termsBody(page)).toBeHidden();
    expect(await text.textContent()).toBe(payload);
    await expect(text).not.toContainText('â€');
    expect(page.url()).toBe(url);
    expect(requests).toEqual([NOTICES_URL]);

    await page.locator('#licenseBack').click();
    await expect(view).toBeHidden();
    await expect(termsBody(page)).toBeVisible();
    await expect(link).toBeFocused();

    await link.click();
    await expect(view).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(view).toBeHidden();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(link).toBeFocused();
  });

  test('web: a failed notices fetch explains itself instead of showing a blank view', async ({ page }) => {
    await serve(page, 200, 404);
    await openTerms(page);

    await page.locator('button#noticesLink').click();
    await expect(page.locator('#licenseView')).toBeVisible();
    await expect(page.locator('#licenseText')).toHaveText(
      "Couldn't load the third-party notices (HTTP 404). The THIRD-PARTY-LICENSES.txt file ships alongside the app.");
  });

  test('web: markup in the fetched notices is shown as text, never parsed', async ({ page }) => {
    const body = '<img src="x" onerror="window.__noticesMarkupRan = true"> <b>bold</b> notices';
    await serve(page);
    await page.route(NOTICES_URL, route => route.fulfill({ status: 200, contentType: 'text/plain', body }));
    await openTerms(page);

    await page.locator('button#noticesLink').click();
    await expect(page.locator('#licenseView')).toBeVisible();
    expect(await page.locator('#licenseText').textContent()).toBe(body);
    await expect(page.locator('#licenseText *')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__noticesMarkupRan)).toBeUndefined();
  });

  for (const desktop of [true, false]) {
    test(`${desktop ? 'desktop' : 'web'}: a failed fetch explains itself instead of showing a blank view`, async ({ page }) => {
      if (desktop) await stubDesktopRuntime(page);
      await serve(page, 404);
      await openTerms(page);
      const url = page.url();

      await page.locator('#licenseLink').click();
      await expect(page.locator('#licenseView')).toBeVisible();
      await expect(page.locator('#licenseText')).toHaveText(
        "Couldn't load the licence text (HTTP 404). The LICENSE file ships alongside the app.");
      expect(page.url()).toBe(url);
    });
  }
});
