import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { ESLint } from 'eslint';

// The repository config, loaded once and shared by every case. Each case is linted as the inline script of a
// planted.html, so the `**/*.html` block (eslint-plugin-html) applies exactly as it does to index.html.
const root = resolve(fileURLToPath(import.meta.url), '../../..');
const eslint = new ESLint({ cwd: root });

// Source line (1-based) of the first line of the planted case: `<script>` sits on line 1.
const PLANTED_FIRST_LINE = 2;

// Only the selector decides: other rules (no-undef and the like) are ignored, and a case is refused when
// no-restricted-syntax reports anywhere within the planted lines.
async function restrictedHits(caseSource) {
  const source = `<script>\n${caseSource}\n</script>\n`;
  const [result] = await eslint.lintText(source, { filePath: resolve(root, 'planted.html') });
  const lastLine = PLANTED_FIRST_LINE + caseSource.split('\n').length - 1;
  return result.messages.filter(m => m.ruleId === 'no-restricted-syntax'
    && m.line >= PLANTED_FIRST_LINE && m.line <= lastLine);
}

// The oracle: raw markup reaching HTML is refused; markup built with `html` and a constant sink value is not.
// Written by hand, independent of the config's selectors.
const refused = [
  ['innerHTML assigned a template with an interpolation', 'el.innerHTML = `<b>${x}</b>`'],
  ['innerHTML assigned a concatenation', "el.innerHTML = '<b>' + x"],
  ['innerHTML assigned a bare variable', 'el.innerHTML = s'],
  ['innerHTML assigned through a computed key', "el['innerHTML'] = s"],
  ['outerHTML assigned a variable', 'el.outerHTML = s'],
  ['srcdoc assigned a variable', 'frame.srcdoc = s'],
  ['insertAdjacentHTML called', "el.insertAdjacentHTML('beforeend', s)"],
  ['createContextualFragment called', 'range.createContextualFragment(s)'],
  ['setHTMLUnsafe called', 'el.setHTMLUnsafe(s)'],
  ['DOMParser parseFromString called', "new DOMParser().parseFromString(s, 'text/html')"],
  ['document.write called', 'document.write(s)'],
  ['document.writeln called', 'document.writeln(s)'],
  ['setHtml handed an untagged template', 'setHtml(el, `<b>${x}</b>`)'],
  ['setHtml handed a string literal', "setHtml(el, '<b>x</b>')"],
  ['setHtml handed a concatenation', 'setHtml(el, a + b)'],
  ['insertHtml handed an untagged template', "insertHtml(el, 'beforeend', `<b>${x}</b>`)"],
  ['markup in an untagged template', 'const s = `<li>${x}</li>`'],
  ['markup in a concatenation', "const s = '<li>' + x"],
  ['escapeHtml called', 'escapeHtml(x)'],
  ['trustedHtml called with no exception comment', 'trustedHtml(x)'],
  ['SafeHtml constructed directly', 'new SafeHtml(x)'],
  ['unquoted attribute value in html', 'html`<a title=${x}>`'],
  ['unquoted attribute value with spaces around the equals sign in html', 'html`<a title = ${x}>`'],
  ['unquoted attribute value with a newline before the interpolation in html', 'html`<a title=\n${x}>`'],
  ['unquoted attribute value after an earlier interpolation in html', 'html`<input ${d} value=${x}>`'],
  ['unquoted attribute value with a backslash-n escape before the interpolation in html', 'html`<a title=\\n${x}>`'],
  ['unquoted attribute value with a literal prefix in html', 'html`<a title=t${x}>`'],
  ['Document.parseHTMLUnsafe called', 'Document.parseHTMLUnsafe(s)'],
  ['document.execCommand insertHTML called', "document.execCommand('insertHTML', false, s)"],
  ['setAttribute srcdoc called', "el.setAttribute('srcdoc', s)"],
  ['setAttribute onclick called', "el.setAttribute('onclick', s)"],
  ['window.document.write called', 'window.document.write(s)'],
  ['Object.assign with an innerHTML property', 'Object.assign(el, { innerHTML: s })'],
  ['spaced equals after an interpolation in html (indistinguishable from an attribute)', 'html`${a} n = ${n}`'],
  ['unquoted attribute value with spaces around the equals sign after an earlier interpolation in html', 'html`<input ${d} value = ${x}>`'],
  ['unquoted attribute value with a newline after the equals sign after an earlier interpolation in html', 'html`<input ${d} value=\n${x}>`'],
  ['unquoted attribute value after a boolean attribute following a quoted value in html', 'html`<button class="btn ${c}" disabled data-id=${id}>`'],
  ['unquoted attribute value after a boolean attribute following an interpolation in html', 'html`<input ${d} disabled value=${x}>`'],
  ['unquoted attribute value after a slash separator in html', 'html`<a href="#"/title=${x}>`'],
  ['insertAdjacentHTML called through call', "el.insertAdjacentHTML.call(el, 'beforeend', s)"],
  ['insertAdjacentHTML read into a variable', 'const f = el.insertAdjacentHTML'],
  ['insertAdjacentHTML destructured from an element', 'const { insertAdjacentHTML } = el'],
  ['ownerDocument.write called', 'el.ownerDocument.write(s)'],
  ['contentDocument.write called', 'frame.contentDocument.write(s)'],
  ['document.write called through call', 'document.write.call(document, s)'],
  ['document.write bound into a variable', 'const w = document.write.bind(document)'],
  ['write destructured from document', 'const { write } = document'],
  ['write destructured under an alias from a contentDocument', 'const { write: w } = frame.contentDocument'],
  ['unquoted attribute value after a slash following a quoted value in html', 'html`<a title="${y}"/class=${x}>`'],
  ['unquoted attribute value after a slash following an interpolation in html', 'html`<input ${d}/value=${x}>`'],
  ['unquoted attribute value after a slash following a boolean attribute in html', 'html`<input ${d} disabled/value=${x}>`'],
  ['unquoted attribute value after a slash following a boolean attribute at the tag start in html', 'html`<a hidden/title=${x}>`'],
  ['unquoted attribute value after a slash directly following the tag name in html', 'html`<a/title=${x}>`'],
  ['document.write called through a computed key', "document['write'](s)"],
  ['window.document.writeln called through a computed key', "window.document['writeln'](s)"],
  ['document reached through a computed window key and written to', "window['document'].write(s)"],
  ['document.writeln bound through a computed key into a variable', "const w = document['writeln'].bind(document)"],
  ['write destructured from document by assignment', '({ write } = document)'],
  ['write destructured from a document parameter default', 'const g = ({ write } = document) => write(s)'],
  ['write destructured from a document nested under a document key', 'const { contentDocument: { write: w } } = frame'],
  ['write destructured through a quoted key from document', "const { 'write': w } = document"],
  ['write destructured from document reached through a computed window key', "const { write } = window['document']"],
  ['write destructured by assignment from a frame document', '({ write: w } = frame.contentDocument)'],
  ['writeln destructured through a quoted key by assignment from a computed window document', "({ 'writeln': w } = window['document'])"],
  ['write destructured from a document nested under a document key with a default', 'const { contentDocument: { write } = {} } = frame'],
  ['write destructured through quoted keys from a document nested under a document key with a default', "const { 'contentDocument': { 'write': w } = {} } = frame"],
  ['write destructured through quoted keys from a document nested under an ownerDocument key', "const { 'ownerDocument': { 'write': w } } = el"],
  ['write called on a bare contentDocument local', 'const { contentDocument } = frame; contentDocument.write(s)'],
  ['write destructured from a bare contentDocument local', 'const { write } = contentDocument'],
  ['write destructured by assignment from a bare ownerDocument local', '({ write: w } = ownerDocument)'],
  ['insertAdjacentHTML called through a template-string key', "el[`insertAdjacentHTML`]('beforeend', s)"],
  ['document.write called through a template-string key', "document[`write`](s)"],
  ['document reached through a template-string window key and written to', "window[`document`].write(s)"],
  ['innerHTML assigned through a template-string key', "el[`innerHTML`] = s"],
  ['insertAdjacentHTML destructured through a template-string key', "const { [`insertAdjacentHTML`]: f } = el"],
  ['write destructured through a template-string key from document', "const { [`write`]: w } = document"],
  ['Object.assign with a template-string innerHTML key', "Object.assign(el, { [`innerHTML`]: s })"],
  ['setAttribute srcdoc named by a template string', "el.setAttribute(`srcdoc`, s)"],
  ['execCommand insertHTML named by a template string', "document.execCommand(`insertHTML`, false, s)"],
  ['setAttribute called through a template-string key with srcdoc', "el[`setAttribute`]('srcdoc', s)"],
  ['execCommand called through a template-string key with insertHTML', "document[`execCommand`]('insertHTML', false, s)"],
  ['literal markup assigned to innerHTML through a template-string key', "el[`innerHTML`] = '<b>x</b>'"],
];

const allowed = [
  ['setHtml handed an html template', 'setHtml(el, html`<b>${x}</b>`)'],
  ['insertHtml handed an html template', "insertHtml(el, 'beforeend', html`<b>${x}</b>`)"],
  ['innerHTML cleared with an empty string', "el.innerHTML = ''"],
  ['innerHTML cleared with an empty template', 'el.innerHTML = ``'],
  ['quoted attribute value in html', 'html`<a title="${x}">`'],
  ['template with no markup', 'const label = `${n} items`'],
  ['setAttribute of a harmless attribute', "el.setAttribute('title', s)"],
  ['quoted attribute value with a literal prefix in html', 'html`<a title="t${x}">`'],
  ['trustedHtml with a reasoned exception comment',
    "// eslint-disable-next-line no-restricted-syntax -- constant markup\ntrustedHtml('<b>x</b>')"],
  ['boolean attribute between quoted attribute values in html', 'html`<a title="${y}" hidden class="${x}">`'],
  ['insertAdjacentElement called', "el.insertAdjacentElement('beforeend', node)"],
  ['text after an interpolation in html', 'html`<p>${a} items</p>`'],
  ['write on a non-document object', 'log.write(s)'],
  ['write destructured from a non-document object', 'const { write } = stream'],
  ['self-closing tag before an interpolation in html', 'html`<br/>${x}`'],
  ['slash between two interpolations in html', 'html`${a}/${b}`'],
  ['slash inside a quoted URL attribute value in html', 'html`<a href="https://github.com/${p}/pull/${n}">`'],
  ['write on a non-document object through a computed key', "log['write'](s)"],
  ['write destructured from a non-document object by assignment', '({ write } = stream)'],
  ['write destructured in a parameter default from a non-document object', 'function f({ write } = stream) {}'],
  ['write destructured from a nested non-document object', 'const { stream: { write } } = x'],
  ['title destructured in a parameter default from document', 'function f({ title } = document) {}'],
  ['title destructured from a nested document key', 'const { document: { title } } = window'],
  ['write destructured from a nested non-document object with a default', 'const { stream: { write } = {} } = x'],
  ['title destructured from a nested document key with a default', 'const { document: { title } = {} } = window'],
  ['document key destructured with a default', 'const { document = {} } = window'],
  ['title read on a bare contentDocument local', 'contentDocument.title'],
  ['write called on a non-document stream local', 'stream.write(s)'],
  ['write on a non-document object through a template-string key', "log[`write`](s)"],
  ['innerHTML cleared with an empty string through a template-string key', "el[`innerHTML`] = ''"],
];

for (const [plants, caseSource] of refused) {
  test(`refuses ${plants}`, async () => {
    const hits = await restrictedHits(caseSource);
    assert.equal(hits.length > 0, true, `no-restricted-syntax must report ${JSON.stringify(caseSource)}`);
  });
}

for (const [plants, caseSource] of allowed) {
  test(`allows ${plants}`, async () => {
    const hits = await restrictedHits(caseSource);
    assert.deepEqual(hits.map(m => m.message), []);
  });
}
