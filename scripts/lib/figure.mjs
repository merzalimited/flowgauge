// A substring check on a figure passes on a larger number ('79%' is inside '179%', '79.5%' and '-79%'),
// so a figure check matches the figure whole: a numeral at either edge may not run on into another digit,
// a decimal or thousands part, or (at the start) a sign. Whitespace runs match any run, because Playwright
// normalises the received text only for string expectations.
/** @param {string} text @returns {RegExp} */
export function figure(text) {
  const body = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const before = /^\d/.test(text) ? '(?<![\\d\\-−])(?<!\\d[.,])'
    : /^[+\-−.,]\d/.test(text) ? '(?<![\\d.,])'
    : /^\p{Sc}\d/u.test(text) ? '(?<![\\d\\-−.,])' : '';
  const after = /\d$/.test(text) ? '(?![\\d]|[.,]\\d)' : /\d[.,]$/.test(text) ? '(?!\\d)' : '';
  return new RegExp(before + body + after);
}
