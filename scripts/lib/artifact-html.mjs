import { Parser } from 'htmlparser2';

// Where an opened artifact sits: a file URL, which names no host. Any src or href that resolves to a
// host therefore loads from another machine, whatever its scheme.
const ARTIFACT_BASE = 'file:///artifact/index.html';

// Every <script>/<link>/<img> whose src, href or xlink:href a browser would load from another machine.
// The HTML parser owns tag spelling and character references and the URL parser owns resolution,
// so an unquoted, entity-encoded or protocol-relative tag cannot slip past the way it would past a
// text pattern. A value the URL parser refuses is reported too: it does not belong in the artifact.
/** @param {string} html @returns {string[]} */
export function externalSubresources(html) {
  /** @type {string[]} */
  const found = [];
  // Not a markup rule but the parser's blind spot: a browser ends a raw-text element at its own end
  // tag written with a trailing slash and htmlparser2 does not, so it would read none of the tags
  // after it. The check covers the whole document on purpose, so it also fires on that spelling
  // inside a comment or a string: the reader cannot tell those apart reliably and fails loudly
  // instead.
  if (/<\/(?:script|style|title|textarea)\//i.test(html)) {
    found.push('raw-text end tag with a trailing slash: the reader cannot see past it');
  }
  const parser = new Parser({
    onopentag(name, attributes) {
      if (!['script', 'link', 'img'].includes(name)) return;
      for (const attribute of ['src', 'href', 'xlink:href']) {
        const value = attributes[attribute];
        if (value === undefined) continue;
        const resolved = URL.canParse(value, ARTIFACT_BASE) ? new URL(value, ARTIFACT_BASE) : null;
        if (resolved === null || resolved.host !== '') found.push(`<${name} ${attribute}="${value}">`);
      }
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

// The content of every <meta> carrying this name, in document order.
/** @param {string} html @param {string} name @returns {string[]} */
export function metaContents(html, name) {
  /** @type {string[]} */
  const found = [];
  const parser = new Parser({
    onopentag(tag, attributes) {
      if (tag !== 'meta' || attributes.name?.toLowerCase() !== name) return;
      if (attributes.content !== undefined) found.push(attributes.content);
    },
  });
  parser.write(html);
  parser.end();
  return found;
}

// Every inline on*= handler attribute with a quoted value, as static HTML or a template string writes it.
/** @param {string} html @returns {string[]} */
export function inlineEventHandlers(html) {
  return [...html.matchAll(/\son[a-z]+=("[^"]*"|'[^']*')/gi)].map(m => m[0].trim());
}
