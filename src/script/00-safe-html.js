// Safe markup: the `html` tagged template, `trustedHtml`, the `setHtml` / `insertHtml` sinks and `escapeHtml`,
// loaded first so every later piece can use them.

// Markup known to be safe. Only `html` and `trustedHtml` make one; data that crossed JSON, IndexedDB or the
// network carries no prototype, so a look-alike `{ markup }` object is never an instance and is escaped as text.
// toString() returns the markup, so a consumer not yet converted can still concatenate or assign it.
class SafeHtml {
  /** @param {string} markup */
  constructor(markup) {
    this.markup = markup;
    Object.freeze(this);
  }
  toString() { return this.markup; }
}
// escapeHtml covers both text-node interpolation and HTML attribute values:
// the encoded set ({ & < > " ' }) is the union of both threat models, so a
// single function is honest about the equivalence rather than implying a
// stricter attribute-only escape exists (it doesn't).
/** @param {unknown} s @returns {string} */
// eslint-disable-next-line no-restricted-syntax -- the one definition of the escaper, used only by html
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => (/** @type {Record<string, string>} */ ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}))[c]); }
// One interpolation as markup: a SafeHtml as it is, an array item by item with no separator, nothing for
// null and undefined, anything else as escaped text.
/** @param {unknown} value @returns {string} */
function interpolatedMarkup(value) {
  if (value instanceof SafeHtml) return value.markup;
  if (Array.isArray(value)) return value.map(interpolatedMarkup).join('');
  if (value == null) return '';
  // eslint-disable-next-line no-restricted-syntax -- html escapes each interpolation once, here
  return escapeHtml(value);
}
// The tagged template every piece builds markup with: html`<p>${text}</p>`.
/** @param {TemplateStringsArray} strings @param {...unknown} values @returns {SafeHtml} */
function html(strings, ...values) {
  if (!Array.isArray(strings) || !Array.isArray(strings.raw) || strings.raw.length !== strings.length) throw new TypeError('html is a template tag: write html`...`, never html(string)');
  // eslint-disable-next-line no-restricted-syntax -- html is the one tag that makes markup from escaped parts
  return new SafeHtml(strings.reduce((markup, text, i) => markup + interpolatedMarkup(values[i - 1]) + text));
}
// Constant markup that carries no data and is not built by `html`.
/** @param {string} markup @returns {SafeHtml} */
// eslint-disable-next-line no-restricted-syntax -- the marker itself; each caller carries its own reason
function trustedHtml(markup) { return new SafeHtml(markup); }
// The two places markup reaches the page. Both refuse anything that is not a SafeHtml.
/** @param {Element} el @param {SafeHtml} markup */
function setHtml(el, markup) {
  if (!(markup instanceof SafeHtml)) throw new TypeError('setHtml needs markup built by html or trustedHtml');
  // eslint-disable-next-line no-restricted-syntax -- setHtml is the one innerHTML sink and takes only a SafeHtml
  el.innerHTML = markup.markup;
}
/** @param {Element} el @param {InsertPosition} position @param {SafeHtml} markup */
function insertHtml(el, position, markup) {
  if (!(markup instanceof SafeHtml)) throw new TypeError('insertHtml needs markup built by html or trustedHtml');
  // eslint-disable-next-line no-restricted-syntax -- insertHtml is the one insertAdjacentHTML sink and takes only a SafeHtml
  el.insertAdjacentHTML(position, markup.markup);
}
