// ESLint config for the Flowgauge dashboard.
//
// The deliverable is a single index.html with one big inline <script>. This
// config lints the JavaScript *inside* that file (eslint-plugin-html extracts
// the <script> blocks) so mistakes get caught before they ship — referencing
// something that doesn't exist, typos in names, dead/unreachable code, a
// duplicate object key. It is NOT a style enforcer.
//
// Run it with:  npm run lint
//
// This is a dev-only tool. It does not touch the artifact, add a build step,
// or introduce a runtime dependency — index.html ships byte-for-byte the same.
import js from '@eslint/js';
import globals from 'globals';
import html from 'eslint-plugin-html';

// Shared by every block below.
const baseRules = {
  ...js.configs.recommended.rules,

  // `catch {}` is used deliberately throughout to swallow expected errors.
  'no-empty': ['error', { allowEmptyCatch: true }],

  // Too noisy for this codebase's defensive "init then assign in branches"
  // style (`let x = null; if (...) x = ...`) — more false alarms than bugs.
  'no-useless-assignment': 'off',
};

// Shared by the Node-tooling and worker blocks below. Unlike the artifact's inline script,
// these ARE standalone programs, so an unused first-party variable is a real defect and blocks.
const nodeRules = {
  ...baseRules,

  'no-unused-vars': ['error', {
    caughtErrors: 'none',
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    // `({ linkProblem, ...correction }) => correction` strips a property on purpose.
    ignoreRestSiblings: true,
  }],

  // 12 historical `throw` sites drop the caught error; rewrapping them is its own campaign,
  // not this correctness gate.
  'preserve-caught-error': 'off',

  // Matchers for aligned CLI output legitimately contain literal runs of spaces.
  'no-regex-spaces': 'off',
};

const DIALOGS = ['alert', 'confirm', 'prompt'];
const DIALOG_NAME_PATTERN = `^(${DIALOGS.join('|')})$`;
const DIALOG_MESSAGE = 'The desktop dialog plugin makes this a denied plugin call (confirm() is an always-truthy Promise); use in-page UI.';

// A colour written in script: a bare hex or rgb()/hsl() string, a bare channel triple, or a hex or
// rgb( colour inside longer markup such as an inline style (the `:not` keeps a bare colour to one
// report). `&#` is excluded so an HTML numeric entity is not read as a hex colour.
const COLOUR_MESSAGE = 'Chart and UI colours come from design tokens: read them through the 06b-chart-theme.js accessors, or use var(--token) in markup.';
const COLOUR_SELECTORS = [
  'Literal[value=/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i]',
  'Literal[value=/^rgba?\\(\\s*\\d/]',
  'Literal[value=/^hsla?\\(/]',
  'Literal[value=/^\\d{1,3}, \\d{1,3}, \\d{1,3}$/]',
  'Literal[value=/(^|[^&\\w])#[0-9a-f]{6}\\b/i]:not([value=/^#[0-9a-f]{6}$/i])',
  'Literal[value=/\\brgba?\\(\\s*\\d/]:not([value=/^rgba?\\(/])',
  'TemplateElement[value.raw=/(^|[^&])#[0-9a-f]{6}\\b/i]',
];

// Markup reaches HTML only through the safe-html helper (src/script/00-safe-html.js): `html` escapes every
// interpolation, and `setHtml` / `insertHtml` are the only sinks. These selectors refuse the common ways around it, so a
// new raw value inserted into HTML usually fails lint; they are a net, not a proof. A legitimate non-HTML use or constant markup carries
// `// eslint-disable-next-line no-restricted-syntax -- <reason>`.
const MARKUP_TEXT = '<\\/?[a-zA-Z!]';
const HTML_SINK_PROPERTIES = '^(innerHTML|outerHTML|srcdoc)$';
const HTML_SINK_METHODS = '^(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|parseFromString)$';
const DOCUMENT_WRITE_METHODS = '^(write|writeln)$';
const DOCUMENT_OBJECTS = '^(document|ownerDocument|contentDocument)$';
/** A selector alternative for a string at `path`: a string literal, or a template literal with no interpolation. @param {string} path @param {string} pattern @param {string} [flags] */
const stringAt = (path, pattern, flags = '') => `[${path}.value=/${pattern}/${flags}], [${path}.type='TemplateLiteral'][${path}.expressions.length=0][${path}.quasis.0.value.cooked=/${pattern}/${flags}]`;
/** The same, also matching an identifier name at `path`. @param {string} path @param {string} pattern */
const nameAt = (path, pattern) => `[${path}.name=/${pattern}/], ${stringAt(path, pattern)}`;
const SINK_MESSAGE = 'Insert markup with setHtml(el, html`...`) or insertHtml(el, position, html`...`); only a constant with no interpolation may be assigned to an HTML sink.';
const HTML_TAG_MESSAGE = 'Build markup with html`...`, which escapes every interpolation; a string or untagged template that holds markup is printed as text or inserted raw.';
const TRUSTED_MESSAGE = 'trustedHtml and new SafeHtml bypass escaping: use html`...`, and only for constant markup add `// eslint-disable-next-line no-restricted-syntax -- <why this markup holds no data>`.';
const ESCAPE_MESSAGE = 'Do not escape by hand: html`...` escapes each interpolation once; pass the raw value.';
const QUOTE_MESSAGE = 'Quote every attribute value in html`...` (title="${x}"); an unquoted value splits on a space and can add attributes.';
// What follows the equals sign of an unquoted value: nothing yet, or a literal prefix with no quote or space.
const UNQUOTED_VALUE_START = '=\\s*[^\\s"\'=<>`]*$';
const UNQUOTED_IN_OPEN_TAG = `<[a-zA-Z][^<>]*[\\s\\/][\\w:.-]+\\s*${UNQUOTED_VALUE_START}`;
const UNQUOTED_AFTER_QUOTE = `^[^<>]*["'](?:[\\s\\/]+[\\w:.-]+)*[\\s\\/]+[\\w:.-]+\\s*${UNQUOTED_VALUE_START}`;
const UNQUOTED_AFTER_INTERPOLATION = `^(?:[\\s\\/]+[\\w:.-]+)*[\\s\\/]+[\\w:.-]+\\s*${UNQUOTED_VALUE_START}`;
const HTML_SAFETY_SELECTORS = [
  // An assignment to an HTML sink, other than a constant with no interpolation (the empty-string clear).
  { selector: `AssignmentExpression:matches(${nameAt('left.property', HTML_SINK_PROPERTIES)}):not([right.type='Literal']):not([right.type='TemplateLiteral'][right.expressions.length=0])`, message: SINK_MESSAGE },
  // An HTML sink method however it is reached: called, called through `.call`, read into a variable or destructured.
  { selector: `MemberExpression:matches(${nameAt('property', HTML_SINK_METHODS)})`, message: SINK_MESSAGE },
  { selector: `ObjectPattern > Property:matches(${nameAt('key', HTML_SINK_METHODS)})`, message: SINK_MESSAGE },
  // document.write and writeln however they are reached: called, called through `.call`, read into a variable, or destructured by declaration, assignment or parameter default, by name, string key or template-string key, directly or nested under a document key, with or without a default.
  { selector: `MemberExpression:matches(${nameAt('property', DOCUMENT_WRITE_METHODS)}):matches([object.name=/${DOCUMENT_OBJECTS}/], ${nameAt('object.property', DOCUMENT_OBJECTS)})`, message: SINK_MESSAGE },
  { selector: `VariableDeclarator:matches([init.name=/${DOCUMENT_OBJECTS}/], ${nameAt('init.property', DOCUMENT_OBJECTS)}) > ObjectPattern.id > Property:matches(${nameAt('key', DOCUMENT_WRITE_METHODS)})`, message: SINK_MESSAGE },
  { selector: `:matches(AssignmentExpression, AssignmentPattern):matches([right.name=/${DOCUMENT_OBJECTS}/], ${nameAt('right.property', DOCUMENT_OBJECTS)}) > ObjectPattern.left > Property:matches(${nameAt('key', DOCUMENT_WRITE_METHODS)})`, message: SINK_MESSAGE },
  { selector: `Property:matches(${nameAt('key', DOCUMENT_OBJECTS)}) > ObjectPattern.value > Property:matches(${nameAt('key', DOCUMENT_WRITE_METHODS)})`, message: SINK_MESSAGE },
  { selector: `Property:matches(${nameAt('key', DOCUMENT_OBJECTS)}) > AssignmentPattern.value > ObjectPattern.left > Property:matches(${nameAt('key', DOCUMENT_WRITE_METHODS)})`, message: SINK_MESSAGE },
  { selector: `CallExpression:matches(${nameAt('callee.property', '^execCommand$')}):matches(${stringAt('arguments.0', '^insertHTML$', 'i')})`, message: SINK_MESSAGE },
  { selector: `CallExpression:matches(${nameAt('callee.property', '^setAttribute$')}):matches(${stringAt('arguments.0', '^(srcdoc|on)', 'i')})`, message: SINK_MESSAGE },
  // An object literal that carries an HTML sink property, as handed to Object.assign.
  { selector: `ObjectExpression > Property:matches(${nameAt('key', HTML_SINK_PROPERTIES)})`, message: SINK_MESSAGE },
  { selector: "CallExpression[callee.name='trustedHtml']", message: TRUSTED_MESSAGE },
  { selector: "NewExpression[callee.name='SafeHtml']", message: TRUSTED_MESSAGE },
  { selector: "Identifier[name='escapeHtml']", message: ESCAPE_MESSAGE },
  // Markup built outside the tag: an untagged template, or a string literal that is an operand of `+` / `+=`, the
  // markup argument of setHtml / insertHtml, or the right side of an HTML sink assignment.
  { selector: `TemplateLiteral:not(TaggedTemplateExpression > TemplateLiteral) > TemplateElement[value.raw=/${MARKUP_TEXT}/]`, message: HTML_TAG_MESSAGE },
  { selector: `BinaryExpression[operator='+'] > Literal[value=/${MARKUP_TEXT}/]`, message: HTML_TAG_MESSAGE },
  { selector: `AssignmentExpression[operator='+='] > Literal.right[value=/${MARKUP_TEXT}/]`, message: HTML_TAG_MESSAGE },
  { selector: `AssignmentExpression:matches(${nameAt('left.property', HTML_SINK_PROPERTIES)}) > Literal.right[value=/${MARKUP_TEXT}/]`, message: HTML_TAG_MESSAGE },
  { selector: `CallExpression[callee.name=/^(setHtml|insertHtml)$/] > Literal[value=/${MARKUP_TEXT}/]`, message: HTML_TAG_MESSAGE },
  // The markup argument of setHtml (second) and insertHtml (third) must be an html`...` result.
  { selector: "CallExpression[callee.name='setHtml'][arguments.1.type=/^(TemplateLiteral|BinaryExpression|Literal)$/]", message: HTML_TAG_MESSAGE },
  { selector: "CallExpression[callee.name='insertHtml'][arguments.2.type=/^(TemplateLiteral|BinaryExpression|Literal)$/]", message: HTML_TAG_MESSAGE },
  // Inside html`...`: an unquoted attribute value, in any whitespace spelling (matched on the cooked text, so an
  // escape such as \n counts as whitespace) and with or without a literal prefix (`title=t${x}`). The quasi either
  // opens the tag (`<a title=`), follows a quoted value (`" title=`, also after boolean attributes) or follows
  // an interpolation (` value=`, also after boolean attributes). A slash also separates attributes (`<a/title=`).
  // Text such as `n = ` after an interpolation looks the same as an attribute, so it is refused too.
  { selector: `TaggedTemplateExpression[tag.name='html'] > TemplateLiteral > TemplateElement[tail=false][value.cooked=/${UNQUOTED_IN_OPEN_TAG}/]`, message: QUOTE_MESSAGE },
  { selector: `TaggedTemplateExpression[tag.name='html'] > TemplateLiteral > TemplateElement[tail=false][value.cooked=/${UNQUOTED_AFTER_QUOTE}/]`, message: QUOTE_MESSAGE },
  { selector: `TaggedTemplateExpression[tag.name='html'] > TemplateLiteral > TemplateElement[tail=false][value.cooked=/${UNQUOTED_AFTER_INTERPOLATION}/]`, message: QUOTE_MESSAGE },
];

export default [
  // index.html (the built artifact) is the lint target — linting it lints the whole
  // assembled <script>. The src/ pieces are byte-significant SLICES of that one script,
  // not standalone-valid modules, so linting them per-file would emit garbage
  // no-undef / no-unused-vars for every cross-section reference. Ignore them.
  { ignores: ['node_modules/**', 'playwright-report/**', 'test-results/**', 'dist/**', 'src/**'] },

  {
    files: ['**/*.html'],
    plugins: { html },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script', // the inline <script> is a classic browser script, not a module.
      globals: {
        ...globals.browser,
        // CDN globals loaded via <script src> in <head> (SRI-locked).
        Chart: 'readonly',
        Papa: 'readonly',
        Dexie: 'readonly',
        dateFns: 'readonly',
      },
    },
    rules: {
      ...baseRules,

      // Blocking — an unused first-party local is dead code. But recognise the
      // codebase's intentional patterns so the linter stays high-signal:
      // `catch (e) {}` that deliberately ignores the error, and `_`-prefixed
      // throwaway names, are not mistakes.
      'no-unused-vars': ['error', {
        caughtErrors: 'none',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      }],

      // Non-breaking spaces (U+00A0) are intentional inside UI copy strings;
      // still catch a stray irregular space in actual code.
      'no-irregular-whitespace': ['error', {
        skipStrings: true,
        skipTemplates: true,
        skipComments: true,
      }],

      // Page code never calls a native JS dialog, in any spelling. The desktop dialog plugin turns
      // alert/confirm into plugin calls the capability denies: alert() rejects and confirm() returns an
      // always-truthy Promise, which headless Chromium never shows. Fix = in-page UI, never a dialog
      // permission (tests/desktop-dialog-guard.spec.ts pins the capability). The property ban below
      // catches the dialog names on any object, because every window alias (top, parent, frames, self,
      // globalThis, opener) reaches the same native dialog, so no host list is needed or can be complete.
      'no-restricted-globals': ['error', ...DIALOGS.map((name) => ({ name, message: DIALOG_MESSAGE }))],
      'no-restricted-syntax': ['error',
        { selector: `MemberExpression[computed=false][property.name=/${DIALOG_NAME_PATTERN}/]`, message: DIALOG_MESSAGE },
        { selector: `MemberExpression[computed=true][property.value=/${DIALOG_NAME_PATTERN}/]`, message: DIALOG_MESSAGE },
        { selector: `MemberExpression[computed=true][property.type='TemplateLiteral'][property.expressions.length=0][property.quasis.0.value.cooked=/${DIALOG_NAME_PATTERN}/]`, message: DIALOG_MESSAGE },
        { selector: `ObjectPattern > Property[key.name=/${DIALOG_NAME_PATTERN}/]`, message: DIALOG_MESSAGE },
        { selector: `ObjectPattern > Property[key.value=/${DIALOG_NAME_PATTERN}/]`, message: DIALOG_MESSAGE },
        // Canvas and UI colours have one source, the design tokens; an alpha argument is the one
        // tolerated literal. tests/chart-theme-tokens.spec.ts catches a colour assembled at run time.
        ...COLOUR_SELECTORS.map((selector) => ({ selector, message: COLOUR_MESSAGE })),
        ...HTML_SAFETY_SELECTORS,
      ],
    },
  },

  // First-party Node tooling: build, verification, and one-off development scripts, plus the hook
  // shells that gate every Bash and Agent tool call — programs the agent platforms spawn, living in
  // dot-directories that read like configuration.
  {
    files: [
      'scripts/**/*.mjs',
      'tools/**/*.mjs',
      '.@(claude|codex)/hooks/**/*.mjs',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: nodeRules,
  },

  // Cloudflare relays run as service workers (fetch handlers, Request/Response, no DOM).
  {
    files: ['workers/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.serviceworker },
    },
    rules: nodeRules,
  },
];
