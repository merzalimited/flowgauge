import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

// The piece whole, loaded as the artifact loads it. A name it does not declare reads as undefined, so a
// missing export fails the test that drives it, never the load.
const source = readFileSync(resolve('src/script/00-safe-html.js'), 'utf8');
const exportOf = name => `typeof ${name} === 'undefined' ? undefined : ${name}`;
const { html, trustedHtml, setHtml, insertHtml, SafeHtml } = vm.runInNewContext(
  `${source}\n;({ ${['html', 'trustedHtml', 'setHtml', 'insertHtml', 'SafeHtml']
    .map(name => `${name}: ${exportOf(name)}`).join(', ')} })`);

const hostile = `<img src=x onerror="a('b')">&`;
// Written by hand from the HTML entity table: & &amp;  < &lt;  > &gt;  " &quot;  ' &#39;
const hostileEscaped = '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;';
const lookAlike = () => JSON.parse('{"markup":"<img src=x>"}');

test('html escapes ampersand, angle brackets and both quote marks in every interpolation of a hostile string', () => {
  assert.equal(String(html`<p title="${hostile}">${hostile}</p>`),
    `<p title="${hostileEscaped}">${hostileEscaped}</p>`);
});

test('html throws a TypeError when called as a plain function on an array without a template raw array', () => {
  assert.throws(() => html(['<b>x</b>']), { name: 'TypeError' });
  assert.throws(() => html(Object.assign(['<b>'], { raw: 'nope' })), { name: 'TypeError' });
});

test('html returns a SafeHtml whose String and toString give the markup', () => {
  const result = html`<b>${'x & y'}</b>`;
  assert.ok(result instanceof SafeHtml);
  assert.equal(String(result), '<b>x &amp; y</b>');
  assert.equal(result.toString(), '<b>x &amp; y</b>');
});

test('html inserts a nested html result and a trustedHtml value unchanged', () => {
  assert.equal(String(html`<p>${html`<i>${'<'}</i>`}${trustedHtml('<b>x</b>')}</p>`),
    '<p><i>&lt;</i><b>x</b></p>');
});

test('html joins an array item by item with no separator and judges each item alone', () => {
  assert.equal(String(html`<ul>${['<a>', trustedHtml('<b>x</b>'), html`<i>${'&'}</i>`, "'"]}</ul>`),
    '<ul>&lt;a&gt;<b>x</b><i>&amp;</i>&#39;</ul>');
});

test('html prints nothing for null and undefined and the text of a number', () => {
  assert.equal(String(html`<p>${null}|${undefined}|${7}</p>`), '<p>||7</p>');
});

test('html escapes a JSON-parsed look-alike of SafeHtml as text', () => {
  const forged = lookAlike();
  assert.ok(!(forged instanceof SafeHtml));
  const result = String(html`<p>${forged}</p>`);
  assert.ok(!result.includes('<img'));
  assert.equal(result, '<p>[object Object]</p>');
});

test('setHtml assigns the markup of a SafeHtml to innerHTML', () => {
  const el = { innerHTML: '' };
  setHtml(el, trustedHtml('<b>x</b>'));
  assert.equal(String(el.innerHTML), '<b>x</b>');
});

test('setHtml throws a TypeError on a plain string and on a look-alike and leaves innerHTML unchanged', () => {
  for (const refused of ['<b>x</b>', lookAlike()]) {
    const el = { innerHTML: 'before' };
    assert.throws(() => setHtml(el, refused), { name: 'TypeError' });
    assert.equal(el.innerHTML, 'before');
  }
});

test('insertHtml passes the position and the markup of a SafeHtml to insertAdjacentHTML', () => {
  const calls = [];
  const el = { insertAdjacentHTML: (position, markup) => calls.push([position, String(markup)]) };
  insertHtml(el, 'beforeend', trustedHtml('<b>x</b>'));
  assert.deepEqual(calls, [['beforeend', '<b>x</b>']]);
});

test('insertHtml throws a TypeError on a plain string and on a look-alike and inserts nothing', () => {
  for (const refused of ['<b>x</b>', lookAlike()]) {
    const calls = [];
    const el = { insertAdjacentHTML: (...args) => calls.push(args) };
    assert.throws(() => insertHtml(el, 'beforeend', refused), { name: 'TypeError' });
    assert.deepEqual(calls, []);
  }
});

test('trustedHtml brands its argument as a SafeHtml whose String is that markup', () => {
  const result = trustedHtml('<b>x</b>');
  assert.ok(result instanceof SafeHtml);
  assert.equal(String(result), '<b>x</b>');
});

test('a SafeHtml instance is frozen', () => {
  assert.ok(Object.isFrozen(trustedHtml('<b>x</b>')));
});
