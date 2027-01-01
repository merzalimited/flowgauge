---
description: The tokens, component patterns, and responsive rules for the Flowgauge dashboard.
---

# Flowgauge design system

This document owns one question: how the interface is built when it is built. It says where every value lives,
which literals are tolerated, which component patterns new work reuses, how explanatory copy is tiered, and
which widths the layout turns at. The rules apply to new and changed Flowgauge interface code. See
[Charts and interaction](ARCHITECTURE.md#charts-and-interaction) for how the browser and desktop layouts work.

## 1. Values live in the token blocks

The token blocks are the `:root`, `[data-theme="light"]`, `[data-cvd="on"]` and `[data-theme="light"][data-cvd="on"]`
rules at the top of the stylesheet, the `src/style/*.css` files: `:root` in `01-tokens.css`, the light theme in
`02-light-theme.css` and the colour-blind blocks in `03-colour-blind-and-base.css`. Every colour, type size,
spacing, radius, shadow, layer (`z-index`) and duration a rule uses comes from a custom property declared in a
token block, and a token block is the only place such a value is written. The Theme choice is Dark, Light or System:
System follows the device's `prefers-color-scheme` and switches live, and Dark is the first-visit default. The
families that exist:

| Family | Tokens |
|---|---|
| Surface and text colour | `--bg` with its `--bg-rgb` channels (the sticky-chrome wash), `--inset` (recessed panels), `--surface`, `--surface-2`, `--border`, `--control-border` (the resting boundary of form inputs and dropdowns and the resting scrollbar thumb, an alias of `--text-faint` that clears 3:1 on every surface), `--text`, `--text-dim`, `--text-faint`; `--wash-rgb` (white channels for hover lifts and soft hairlines); `--backdrop` (the modal and detail dim, harder in the light theme) |
| Connector marks | `--github-mark-color`, white in dark and black in light. |
| Standard look | `--standard-bg`, `--standard-accent-rgb`, `--standard-surface`, `--standard-border`, `--standard-text`, `--standard-text-dim`, `--standard-text-faint`: the standard look's own values, set in `:root` and `[data-theme="light"]`. The `:root` aliases `--bg`, `--accent-rgb`, `--surface`, `--border`, `--text`, `--text-dim` and `--text-faint` read them. Chart ink, on a canvas or not, copied images and the ink of a filled Act chip read these directly and never take an Omarchy theme |
| Brand accent | `--accent`, `--accent-rgb` (channels for tints), `--accent-tint` (badge and hover wash), `--accent-hover`, `--accent-pressed`, `--accent-text` (text grade), `--on-accent` (ink on a solid primary button) and `--accent-2` |
| Selection | `--selection-rgb`, `--selection-ink` and `--selection-mark` default to the brand channels, text grade and accent. `--selection-tint` uses `--selection-alpha` for selected controls and rows. `--segment-tint` uses `--segment-alpha` for selected segments. |
| Data colour | `--accent-4` with its `--accent-4-rgb` channels (data blue, independent of brand blue), `--chart-opened` and `--chart-closed` (bug bars and swatches), the percentile scale `--p50`, `--p70`, `--p85`, `--p95` with their `--pNN-rgb` channels, fast to slow, and the confidence aliases `--conf50` to `--conf95`, the same scale reversed |
| State colour | `--good`, `--warn`, `--bad` for application state. `--bad` and `--warn` also mark an Act or Watch verdict. `--warn-edge` is the Watch chip border. |
| Workflow category | `--cat-todo-rgb`, `--cat-active-rgb`, `--cat-wait-rgb`, `--cat-done-rgb`, `--cat-abandoned-rgb` channels, retuned in each appearance independently of data blue and percentile colours; read by the cumulative flow diagram, the bug-status chart, the quality legend, the stage editor's column tops and Epic progress |
| Chart grid | `--chart-grid`, the gridline colour, overridden in the light theme |
| Chart neutral | `--chart-neutral-rgb`, `--chart-neutral-soft-rgb`, `--chart-neutral-faint-rgb` channels for estimated, unmarked and out-of-scope canvas ink; theme-static, the same in every block |
| Chart neutral exception | `--chart-neutral-exception-rgb` for unresolved Done-category bug bars: aliases the faint neutral (#919cab) in dark and the neutral (#545e6c) in light; colour-blind appearances inherit their theme alias |
| Usage heatmap ramp | `--usage-heat-0` to `--usage-heat-4`, opaque steps from quiet to peak in one hue, each lighter or darker than the last so the ramp rises; the quiet to peak ratio over `--standard-surface` clears 3:1 in dark, light and colour-blind-safe appearances, which inherit the theme's values |
| Usage tool colours and Token flow | `--usage-flow-height` for the wide plot, `--usage-flow-surface`, `--usage-flow-popover`, `--usage-flow-text` and `--usage-flow-muted` for its surfaces and label ink, `--usage-flow-codex`, `--usage-flow-claude`, `--usage-flow-antigravity` and `--usage-flow-unknown` for tool ink across the charts, table and session pills, and `--usage-flow-orange-idle`, `--usage-flow-blue-idle`, `--usage-flow-active`, `--usage-flow-dim` and `--usage-flow-endpoint-dim` for inspection opacity. The plot palette follows the light and colour-vision tokens. The three tool hues are the owner's brand-aligned choice, Claude Code warm terracotta orange, Codex crisp blue and Antigravity violet, retuned in each appearance to clear 3:1 on the Usage surfaces; the colour-blind-safe sets separate Codex and Antigravity by lightness, and the orange idle opacity follows the orange tool. |
| Breakdown palette | `--bd-1-rgb` to `--bd-6-rgb` channels for the breakdown groups, retuned in each appearance, and `--bd-other-rgb` for the receding Other group |
| Spacing | `--space-0-5`, `--space-1`, `--space-1-5`, `--space-2` to `--space-7` (2, 4, 6, 8, 12, 16, 24, 32, 40px); a half-step name sits between its neighbours |
| Radius | `--r-xs`, `--r-sm`, `--r-md`, `--r-lg`, `--r-pill`; `50%` stays literal for circles |
| Type | `--fs-2xs` to `--fs-5xl`, plus `--fs-6xl` for the storefront hero; `--font-ui`, `--font-display`, `--font-mono`; `--fw-regular`, `--fw-medium`, `--fw-semibold`, `--fw-bold` (400 to 700) and `--fw-extrabold` (800, for `--font-display` only, because the other two families ship 400 to 700); `--lh-none`, `--lh-tight`, `--lh-snug`, `--lh-normal`, `--lh-relaxed` (1, 1.2, 1.4, 1.5, 1.6) |
| Chrome | `--select-caret` (per theme), `--prose-max-w`, `--shell-max` (1340px, the one centred width the header row, the view-mode strip's content and `main` share, while the header and strip bands span the window), `--disabled-opacity`, `--blur-chrome` (the backdrop blur of the frosted sticky chrome, which the Linux desktop app does not use) |
| Layer | `--z-local`, `--z-sticky` (the sticky chrome), `--z-popover` (anchored panels, the snapshot panel, and the coach chat bubble and window), `--z-dock` (the live refresh dock, above every popover), `--z-float` (the Analysis settings panel), `--z-drawer` (the filters drawer), `--z-backdrop` (the detail dim), `--z-modal` (the detail panel, the stage editor, the privacy modal and the coach chat at full screen), `--z-tip` (tooltips, icon tips and the chart date popover, above modals on purpose), in ladder order from lowest to highest; `--z-local` is a component-local raise inside its own stacking context, never a global rung |
| Elevation | `--shadow-raised`, `--shadow-overlay`, `--shadow-modal`, each with a lighter variant in `[data-theme="light"]` |
| Edge | `--focus-ring` (keyboard focus uses `--selection-mark` by default and `--selection-ink` on the tint inside date filter pills and selected Usage pull request rows), `--ring-focus` (its shadow ring), `--ring-accent`, `--ring-hover`, `--ring-selected` (1px inner edge in `--selection-ink`), `--tab-underline`, `--stripe-selected`, `--ring-border`, `--ring-surface`, `--stripe-start` and `--stripe-end` (drag feedback) |
| Motion | `--dur-fast`, `--dur-base`, `--dur-slow`, `--dur-sweep`, `--dur-stagger`, `--dur-instant`, `--delay-instant`, `--ease` |

- A colour that differs by theme is a token overridden in the theme blocks. A per-site `[data-theme="light"] .x`
  override means the token is missing; add the token instead.
- Colour says one thing at a time. The percentile scale and its confidence aliases colour only what shows a percentile
  or a forecast confidence: chart percentile lines and bands, the Aging chart's band key, the forecast ladder and
  calendar, the distribution strip and its chips, the Service Level Expectation, the sprint headline, the Coach ladder,
  the item detail's age band and the Epic forecast bands and confidence markers. Charts without percentiles use data
  blue or workflow category channels.
  Bug flow bars take `--chart-opened` and `--chart-closed`, which alias `--p95` and `--p50` in colour-blind mode.
  Abandoned over time uses `pctText(95)`. Flow bars clear 3:1 against the card in every appearance. Fill and border
  use the same opaque ink except in a partial week, when the fill takes 0.30 alpha and the border stays opaque.
- An unresolved Done-category bug remains a neutral slate exception, distinct from delivered-work category ink.
  Its `--chart-neutral-exception-rgb` fill at 0.75 alpha clears 3:1 against the actual chart surface in both light
  appearances; its border is opaque. Dark appearances retain the faint-neutral fill and border.
- In the same appearance, every breakdown and workflow category colour differs from every percentile data
  channel, text-grade percentile and confidence alias. Each categorical family has distinct entries; the two
  families may share colours. Other stays neutral at its existing quieter alpha. Named legends, point shapes
  and glyphs preserve category identity alongside hue. Opaque category marks clear 3:1 against the card,
  and legend labels use neutral text ink at 4.5:1 or better.
  Throughput's per-type segments reuse the breakdown palette and chip bar; its reference lines paint above the stacks.

  CVD means colour vision deficiency. Breakdown columns 1–6 are `--bd-1-rgb` through `--bd-6-rgb`; Other is `--bd-other-rgb`.

  | Appearance | 1 | 2 | 3 | 4 | 5 | 6 | Other |
  |---|---|---|---|---|---|---|---|
  | Dark | #9f8cf4 | #37b7c8 | #de78b0 | #5e9edf | #b261be | #aed7f5 | #8a94a5 |
  | Light | #6040a0 | #086d7e | #a5266c | #295f9f | #781b7e | #608ab5 | #646e7c |
  | Dark + CVD | #b5efe6 | #c76486 | #cccccc | #278b84 | #e09fb2 | #a4546f | #7f8996 |
  | Light + CVD | #7e1945 | #1e6c67 | #242424 | #003c39 | #9e4766 | #b4787e | #737b86 |

  Workflow columns map to `--cat-todo-rgb`, `--cat-active-rgb`, `--cat-wait-rgb`, `--cat-done-rgb`
  and `--cat-abandoned-rgb`.

  | Appearance | To Do | Active | Waiting | Done | Abandoned |
  |---|---|---|---|---|---|
  | Dark | #5e9edf | #9b87f5 | #de78b0 | #2fb8a6 | #8a94a5 |
  | Light | #295f9f | #6d4de6 | #a5266c | #0f8573 | #58616d |
  | Dark + CVD | #b5efe6 | #c76486 | #e09fb2 | #278b84 | #9e9e9e |
  | Light + CVD | #1e6c67 | #7e1945 | #9e4766 | #003c39 | #58616d |

  Colour-blind mode uses teal, rose and neutral category ink alongside the unchanged blue-to-orange percentile scale. Check category identity with the named legends, shapes and lightness as well as hue under deuteranopia and protanopia; this is not a universal perception guarantee. Light teal and abandoned-neutral category channels allow for the cumulative-flow ramp's existing lightened border.

- The state colours mark application state and an Act or Watch verdict, and nothing else. Application state is chrome
  outside every surface that presents data: a destructive control and every failed operation's message wherever it
  appears, including the error banner, the Coach chat's error and the item detail's failed copy message (`--bad`); a
  completed operation's confirmation, the header's local and categorised badges and the live board's connection dot
  (`--good`); and the Snapshots storage meter (`--warn`, then `--bad`). The error banner's fill borrows the `--p95-rgb`
  channel as its tint. An Act verdict is `--bad` and a Watch verdict `--warn`, on the verdict marks under Chips and
  badges only: the Coach tag, bar and sparkline's primary series, the forecast's stability chip, by-date mark and
  by-date figure, and the sample guard's icon. `--good` marks no verdict.
- A figure with no verdict mark carries no state colour: a tile or trend delta is `--text` or `--text-dim`, and no tile,
  card, advisory banner, list or panel reads a state colour for a verdict. `scripts/lib/design-tokens.test.mjs` lists every
  rule that reads either family and fails on a reader outside the lists.
- The light theme's text-grade `--good`, `--warn`, `--p50`, `--p70` and `--p85` clear 4.5 to 1 as small text on
  `--surface`, `--bg` and `--surface-2`, and on the tightest tinted site, the headline tile's gradient, which
  `tests/light-accent-text.spec.ts` measures against the pixels drawn. The light `--bad` (`#a43f25`) and the light
  colour-blind `--bad` (`#9c4100`) clear 4.5 to 1 as the error banner's message on the banner's tint, in all four modes,
  measured by the same spec against the pixels drawn. Ink on a fixed fill is `--standard-bg`, so it reads
  the same while following an Omarchy theme: the `--bad` fills (the danger button's hover and pressed fill, the Act badge
  and the sample guard's icon) and the confidence picker's active button on its `--conf*` fill.
- A tint is `rgb(var(--x-rgb) / a)` over one of the channel tokens (`--accent-rgb`, `--standard-accent-rgb`, `--selection-rgb`,
  `--accent-4-rgb`, `--bg-rgb`, `--wash-rgb`, `--pNN-rgb`, `--cat-*-rgb`, `--chart-neutral-*-rgb`): the channel comes from
  the token, only the alpha is written at the site. The standard accent wash is `var(--accent-tint)`.
- A spacing value is a step, a `calc()` composition of steps such as `calc(2 * var(--space-6))`, or a registered
  component property such as `--coach-viz-w`, which its component's rule declares and `scripts/lib/design-tokens.test.mjs`
  lists in `sheetFamilies`.
- `--chrome-h` is not a token: the shell sets it on the root at runtime from the measured sticky chrome height, and
  rules read it as `var(--chrome-h, 0px)`, never a pixel constant.
- **Opaque chrome (Linux desktop app).** The Linux desktop app sets `data-chrome="opaque"` on `html`, and the header and view strip fill `--bg` with no backdrop blur, so WebKitGTK never composites a translucent sticky bar over a scrolling page; their `--border` hairline is the only edge between the chrome and the page.
- A line height is the step for its text: `--lh-none` for single-line glyphs and numerals, `--lh-tight` for headings and
  buttons, `--lh-snug` for compact text in tiles, chips and captions, `--lh-normal` for body text (the root default) and
  notes, `--lh-relaxed` for reading copy.
- A new overlay takes an existing layer rung; a new rung is an owner decision. A stagger delay is
  `calc(n * var(--dur-stagger))`, and every transition and animation writes `var(--ease)` as its timing function.
  The reduced-motion reset reads `--dur-instant` and `--delay-instant`.
- Canvas charts cannot read `var()`, so every canvas colour is read through the accessors in
  `src/script/06b-chart-theme.js` (`chartTheme`, `chartDefaults`, `pctHex`, `pctRgba`, `pctText`, `mcConfColor`,
  `mcConfText`, `chartAccentHex`, `chartAccentRgba`, `catRgb`, `catHex`, `catRgba`, and the breakdown palette),
  which read the computed tokens and are refreshed by `applyAppearance()` after every theme or colour-blind change.
  A token that resolves empty throws. No JavaScript copy of a colour exists: a new chart colour is a token plus,
  where no accessor reads it yet, a field in that seam. `npm run lint` forbids a colour literal in script, and
  markup written from script uses `var(--token)`; an alpha argument is the one tolerated literal, and section 2 lists the Omarchy solver's ends, which are numbers the lint does not match.
  `tests/chart-presentation.spec.ts` walks every built chart and proves its colours equal their tokens, which also
  catches the one case the lint cannot see, a colour assembled from numbers at run time.
- **Omarchy theme (desktop app only).** On Linux the desktop app can follow the Omarchy mode and accent.
  `omarchyPalette` in `src/script/06e-omarchy-palette.js` accepts six-digit hex colours and a dark or light mode
  consistent with the order of background and foreground luminance. It keeps only the mode and accent.
  - **Accent scope.** In `src/script/17a-header-popovers.js`, `applyAppearance()` sets the mode and colour-blind
    attributes before reading the standard surfaces. It writes only `--selection-rgb`, `--selection-ink` and
    `--selection-mark` on `html` and clears all three on the standard look. They colour selected controls, the active
    tab underline and keyboard focus. Ordinary actions, hover, drag feedback, badges, calendar days, charts, copied
    images, backgrounds and general text keep the standard palette of the effective mode.
  - **Contrast.** The mark must clear 3:1 against the canvas, inset, card and track. Selection ink must clear
    4.6:1 against these surfaces and their selection washes, including the selected segment. This leaves room
    for rounding above the 4.5:1 text minimum. For each role, `omarchySolveInk` keeps the accent when it clears
    the bar, otherwise moving in 2% steps towards white in dark mode or black in light mode.
  - **Mode.** `effectiveTheme()` in `src/script/03-state.js` returns the palette's mode while one is in force, else the
    saved `state.theme`, which a theme's mode never overwrites. When the effective mode changes, the dashboard and the
    Usage view redraw their canvases once; a change that keeps the mode is CSS alone.
  - **Menu.** The theme toggle's first option, `Omarchy`, is hidden unless the desktop app reports Omarchy. Choosing Dark
    or Light on Omarchy stores `standard` under `flowDash.omarchyLook`, and choosing Omarchy removes that key; any other
    stored value means follow. The three note texts are `OMARCHY_LOOK_NOTES` in `src/script/17a-header-popovers.js`.
  - **Live update.** A timer started at startup only on the desktop app under Omarchy calls `pollOmarchyTheme()` every
    `OMARCHY_THEME_POLL_MS` (2000 ms), through `omarchy_theme_read`, and choosing Omarchy reads at once. An unchanged
    answer does no work. A theme swap removes Omarchy's theme folder for a moment, so one answer that is not a usable
    theme keeps the palette in force, and a second in a row gives the standard look. An answer that arrives after the
    choice has changed is ignored.
- The global `prefers-reduced-motion` reset shortens every animation and transition, so no surface adds a rule for
  timing alone. A surface whose motion carries more than timing adds its own reduced-motion rule that removes the
  movement or shows a static state instead: the blocker-row hover lift and the indeterminate live-progress bar are
  the precedents.
- The same reset shortens every transition to `--dur-instant` without changing which properties transition, and an
  element that sets no `transition-property` transitions `all`. Under reduced motion such an element's layout changes,
  such as margin, padding or gap, therefore settle after the redraw rather than with it. Where an element kept across a
  redraw can change its geometry and the redraw then sets a scroll position, a late change that lengthens the
  scrolling content or shrinks its viewport moves the end away from that position, so that element sets
  `transition-property: none`. The Coach chat's foot, status line, alert and transcript are the precedent, in
  `src/style/16-flow-coach.css`: when the chat is following the latest turn, `renderCoachAiPanel()` in
  `src/script/07c-coach-ai.js` scrolls the transcript to its end. A Usage chart's canvas is the second: a sub-view
  switch sizes the charts it shows at once, from their hidden 0×0, and the pointer then finds their bars, so
  `#usageView canvas` in `src/style/04b-usage.css` sets it too.

`tests/design-tokens.spec.ts` polices font size, font weight, line height, radius and font family outright, and
`scripts/lib/design-tokens.test.mjs` pins uppercase and label tracking to the label grammar and holds every rule
outside the token blocks to zero raw values for six more:

| Property | What it counts |
|---|---|
| Colour | Each hex, colour function (`rgb()`, `hsl()`, `oklch()` and the rest, `color-mix()`) and named colour, in any declaration but shadows and masks |
| Spacing | Each non-zero `px` value in a margin, padding, gap or inset (`top`, `right`, `bottom`, `left`), a `1px` nudge excepted, alone or inside `calc()` or `clamp()` |
| Shadow | Each `box-shadow` or `text-shadow` that writes its own offset or colour |
| Layer | Each `z-index` that writes a number |
| Duration | Each non-zero duration or delay in a `transition` or `animation` |
| Easing | Each transition or animation item that does not read `var(--ease)`, whether its timing function is written or omitted |

A value read through `var()` is not counted, but a raw fallback inside it is. Every property is held at zero: any
site fails the test, which lists each offending rule.

## 2. Tolerated literals

| Literal | Why |
|---|---|
| `border-radius: 50%` | A circle is geometry, not a step on the radius scale |
| `inherit` for `font-size`, `font-weight`, `line-height` and `font-family` | Passes the value through unchanged |
| Chart.js `font: { family, size }`, and the weight in a canvas font string | A canvas font string cannot resolve `var()` |
| The alpha in `rgb(var(--x-rgb) / a)`, and the alpha argument to a chart-theme accessor such as `pctRgba(rank, a)` | The channel is the token |
| Geometry: `width`, `height`, `min-` and `max-` sizes, an icon's `stroke-width`, `1px` hairline borders, `2px` outline rings, percentages and viewport units | Not a scale; sized to the content or the viewport |
| The hex baked into `--select-caret`'s SVG | A `data:` image cannot read `currentColor` or `var()`; the literal lives inside the token, once per theme |
| `1px` in a margin, padding, gap or inset | A hairline nudge, not a step on the spacing scale |
| The info glyph's `translate(-0.5px, 0.5px)`, combined with `-50%` for native targets | Centres the existing italic `i` ink independently of the circle; fixed optical geometry, not spacing |
| `line-height` in `px` | Geometry: centres one line in a fixed-height cell |
| `0` and `none` | Not a value |
| `0s`, `0ms` and `0px` | Zero is not a value on any scale |
| `transparent` and `currentColor` | Keywords that carry no colour of their own |
| The colour stops of a `mask-image` gradient | A mask reads alpha only |
| The black and white channel arrays `OMARCHY_BLACK` and `OMARCHY_WHITE` in `src/script/06e-omarchy-palette.js` | The two ends of the sRGB range that the Omarchy solver mixes toward. They are numbers in an array, so the colour lint does not match them. A colour mixed from them reaches the page only as a solved token value |

Anything else written raw is a stray.

## 3. Component grammar

Each area below keeps every rule in one file, and a new rule joins its area's file. A rule naming an area's class lives with that area wherever it renders; a shared grammar lives with its grammar.

| Area | File | Holds |
|---|---|---|
| Tokens | `src/style/01-tokens.css` | The `:root` token block: the values every rule reads, the standard look's own copies, and the themed-select chevron. |
| Light theme | `src/style/02-light-theme.css` | The `[data-theme="light"]` token block: the contrast-darkened text grades, the accent as text, the backdrop and the lighter elevation. |
| Colour-blind and base | `src/style/03-colour-blind-and-base.css` | The `[data-cvd="on"]` colour-blind palette blocks, the visually hidden rule, the popup surface, the label, card-part and stacked-part type grammars, the reduce-motion rule, and the themed scrollbars and native colour scheme. |
| Controls | `src/style/03a-controls.css` | The focus ring; the button, chip, segmented, themed-select and link-button grammars; the Filters and settings drawer, with its controls, filters, multi-select, completion rule, active-filters bar and filter pills; and the period toggle. |
| Layout | `src/style/03b-layout.css` | The flat page canvas (`html` and `body`), `main`, the storefront's viewport fill, the dashboard grid, the page footer, the phone overrides for `main` and `body`, and the phone priority block and integrity cue. |
| Empty state | `src/style/04-empty-state.css` | The storefront, its faded chart preview and entrance rise, the reload prompt, and the phone overrides for the storefront. |
| Connect | `src/style/04a-connect.css` | Every selector naming `live-`, `github-` or `connect-`: the Connect a source card, the live Jira board, GitHub, their header chips, and the live-credential banner. |
| Usage | `src/style/04b-usage.css` | Every selector naming `usage`, `#usage` or `body.usage-open`: the Usage tab's view with its Desktop settings and the hosted demo's sample note, the Usage switch, and the rule that hides the Flow Coach while Usage is open. |
| Stage editor | `src/style/05-stage-editor.css` | The ordered stage editor, the override hint, intro and grid, and the stage-editor modal. |
| Headline strip | `src/style/05a-headline-strip.css` | The KPI tiles, clusters and groups, the SLE headline, the KPI rise, KPI context, clickable tiles, KPI labels, segments and chips, the distribution tile, the strip row `#kpiRow` and the headline details. |
| Cards | `src/style/05b-cards.css` | The card frame, header, title, body and empty states, the header count and controls, the Deployment Frequency header, subtitles, the unavailable state, and the phone override for header controls. |
| Charts | `src/style/05c-charts.css` | Chart holders, the scatter view toggle, the per-chart date control and popover, the Cycle Time toggle, the Lead and Cycle grid, small multiples, the Lead Time legend, chart cursors, the chart List button, footnotes and flow bars. |
| Forecast | `src/style/06-forecast.css` | The Monte Carlo grid, inputs, results, sampling, what-if, forecast chart and the when-forecast calendar. |
| Banners and notifications | `src/style/08-banners-and-notifications.css` | The error banner, page banners, notification rows, and the phone override for page banners. |
| Privacy modal | `src/style/08a-privacy-modal.css` | The privacy modal. |
| Tooltips | `src/style/09-tooltips.css` | The info button, tooltip popover and icon tip. |
| Analysis settings panel | `src/style/10-tweaks-panel.css` | The Analysis settings panel. |
| Snapshots | `src/style/10a-snapshots.css` | The popover panel chrome every popover panel reuses, then the Snapshot panel header, body, rows, rename, save, empty state and quota. |
| Export | `src/style/10b-export.css` | The Export panel tiles, chart-chip grid and chrome. |
| Header | `src/style/11-header.css` | The sticky header wrapper, skip link, header bar, brand, privacy pill, the hosted demo's Sample chip, file chip, the view-mode strip with its breakdown lens, the header's action buttons, the Tools panel, the Boards switcher and its panel, and the phone overrides for the header and strip. |
| Inferred badge | `src/style/13-inferred-badge.css` | The inferred-status badge in the header: its dot and its confirmed state. |
| Aging detail | `src/style/14-aging-detail.css` | The shared detail panel, aging details, talking preview, blocked list, cause chips and Epics. |
| Blocker clusters | `src/style/14a-blocker-clusters.css` | The blocker clusters. |
| Tabs | `src/style/15-tabs.css` | The tab strip, tab panes, pane intro and the phone tab strip. |
| Flow Coach | `src/style/16-flow-coach.css` | The Flow Coach pane: the briefing list and its rows, the collapsible body, the Planned preview rows, the coach view switch, the coach chat window and its provider picker, and the hosted demo's sample conversation card. |
| Quality cluster | `src/style/17-quality-cluster.css` | The quality cluster and its titles. |
| Customise | `src/style/19-customise.css` | The customise bar, tile edit state, drag grip and reorder cues, tile and cluster controls, hidden-tile tray and saved cue. |
| Appearance | `src/style/20-appearance.css` | The Appearance panel: its note, its width and its body layout. |
| Print | `src/style/21-print.css` | The print stylesheet. |

**Buttons.** Every button-shaped control is `.btn` plus one variant: `.btn-ghost` (bordered, transparent),
`.btn-primary` (the accent-filled action), or `.btn-icon` (square, padding only, `1.2em` icon);
`.btn-ghost.btn-icon` is a bordered square. `.btn-danger` is the destructive tone on a ghost, carried by every action
that removes a connection or discards stored data (Disconnect, Forget, clearing a saved sign-in, and the Confirm step of a delete), so none of
them reads as the primary action. The Disconnect item in a board menu is a menu item, outside the base, and takes the
same `--bad` tone through `.live-board-action-danger`; a control that restores defaults or opens a confirm step stays a
plain ghost. The base defines rest, hover, pressed (`:active`), keyboard focus (the global `:focus-visible` ring), disabled
(`--disabled-opacity`), busy and selected (`[aria-pressed="true"]`, never a class; a switch (`role="switch"`) marks its on state with `aria-checked="true"` through the same rule) once, and colour and state live there
only; a transient status cue on one control, such as the copy button's `--good` confirmation, is the one exception.
Busy is `[aria-disabled="true"]`, never a class: the disabled look with the `progress` cursor and no hover or pressed
paint, for a control that stays focusable and pressable so it can say why it refuses; native `:disabled` keeps the
default cursor. A
site rule may add layout (position, margin, width, hit-slop) and, where a family needs it, its shape, size or type:
the info button's mono-lettered circle (`.info-btn`), the strip's compact padding at narrow widths, the storefront
CTAs, one step larger (`.empty-state-ctas .btn`), and the Usage cost dots' 24px box (`.usage-pr-dot`). Outside the base: `.brand-home` (the wordmark), `.local-pill` (the web privacy cue, a chip that opens Privacy and terms), `.linklike` (a
button dressed as a link), segmented-control options, chips, badges and the per-chart window chip (each under its own pattern below), and row,
tile, tab and menu-item surfaces. `tests/button-grammar.spec.ts` pins the
states and the destructive tone, and `scripts/lib/button-grammar.test.mjs` walks every `<button>` in `src/` against
this boundary and holds the actions that carry the tone.

**Pointer targets.** Compact icon buttons and removable-chip controls expose a rectangular pointer target
containing a 24×24 CSS-pixel square. A small drawn control may use a transparent pseudo-element centred on the
control to reach that minimum without changing its visible size; neighbouring targets must remain usable.
The chart card copy button (`.chart-copy-btn`) instead has a native box of at least 24×24 CSS pixels, with
`--space-5` as its minimum inline and block size.
The Currently blocked, Open bugs now and Bugs closed info buttons use native 24px boxes with a centred 14px
circle on `::after` that inherits the base button's paint and keyboard ring. The separate `::before` glyph
uses the existing mono, size and weight tokens and shifts half a pixel left and down to centre its italic ink.
An isolated button stacking context raises the glyph above the circle with `--z-local`. Token-based negative
margins preserve the original 14px layout footprint and blocked-label offset; content-box clipping keeps the
native box unpainted. Other info glyphs use the same optical shift inside the button's circle.
Other info buttons and the filter-pill remover retain their invisible hit areas, and the tooltip close keeps
its own hit area. Chips, segmented options, links, rows, tiles and menu items remain outside the button grammar;
the target rule does not change that boundary. Automated audits include WCAG 2.2 AA rules and complement driven
pointer and keyboard checks; they do not establish all WCAG 2.2 compliance.

**Control names.** A form control's name never depends on its placeholder: it takes a `<label for>` where the
design shows a label element, otherwise an `aria-label` carrying the visible label's words. An Analysis settings slider takes
its row label through `aria-label` from the one `label` string in `TWEAK_SPEC`, because the row's label element
also holds the "edited" marker. `tests/accessibility.spec.ts` pins both.

**Popups.** Every popup paints one surface, the shared popup rule in `src/style/03-colour-blind-and-base.css`: a `--surface`
background, a `1px` `--border` edge and `--shadow-overlay`. Its members are the anchored panels (`.snapshot-panel`:
Tools, snapshots, export, notifications, appearance, the Boards switcher, and the live-board and GitHub menus), the tooltip popover, the icon tip,
the chart date popover, the Usage Repository and Branch panels (`#usageRepoPanel` and `#usageBranchPanel`),
the Usage Pricing & data popover (`#usagePricingPop`), the Usage KPI popover (`.usage-kpi-pop`) and the Cost by model tip (`.usage-chart-tip`), and a new popup joins the selector list of that rule. The rule a popup keeps for itself
adds position, size, padding, radius, motion and its layer rung: `--z-popover` for an anchored panel, `--z-tip` for a
tooltip or a popover that must clear a modal. Two departures stay with the popup: the top border of the icon tip is the
transparent bridge that lets the pointer reach it, so it draws the same edge with `--ring-border`, and a pinned tooltip
turns its border `--accent`. `tests/design-tokens.spec.ts` pins the surface in both themes.

**Snapshots.** Snapshot storage details use `--fs-sm`, `--text-dim` and `--lh-snug`, with `0 var(--space-4) var(--space-1-5)` padding and a paragraph margin of `var(--space-1) 0 0`. The Snapshot panel uses one viewport-bounded scroll region for its list, storage explanation and save controls; its name input can shrink within the save row. Snapshot row names and metadata wrap within their available column so row actions cannot introduce horizontal panel scrolling.

**Coach chat window.** The desktop coach chat is a bubble and a window fixed to the bottom-right corner over every
tab. The bubble is `.btn.btn-primary` with a site rule for its position, round shape and size; the registered
component property `--coach-bubble-size` sets that size once, for the bubble and for the window's offset above it.
The window paints the popup surface (`--surface`, a `1px` `--border` edge, `--shadow-overlay`) from its own rule and
sits on `--z-popover`, first among the popovers in the document, so a popover opened after it paints over it. It has
a fixed height that stops below the sticky chrome (`--chrome-h`), a pinned head and foot, and one scrolling region
between them. In that layout the middle region, `.coach-ai-scroll` in `src/style/16-flow-coach.css`, is the element
that scrolls: a flex child with `min-height: 0`,
`overflow-y: auto` and `overscroll-behavior: contain`, so a wheel or swipe that reaches its end stops there instead of
scrolling the page underneath. A bounded overlay with a pinned head and foot reuses this layout, with the containment
always on the element that scrolls. At full screen it covers the viewport on `--z-modal` over `--bg`, with its content in a centred reading
column `760px` wide. Both are hidden while the Analysis settings panel is open. A coach answer is reading copy: paragraphs and
list items at `--fs-sm` on `--lh-relaxed`, a heading at `--fs-base` and `--fw-semibold` on `--lh-tight`, bold at
`--fw-semibold`. The lines around an answer are `--fs-xs`: the "Computed:" and "Read guide:" lines above it in `--font-mono` and
`--text-faint`, and the "Unverified figure" and "Possibly out of date" lines under it in `--text`, each led by the
`warning` drawing with its lead words in bold. An answer that names a chart closes with a Show me action: a `.btn.btn-ghost` per chart in a `.coach-ai-row`,
reusing the Guides "Show me on the dashboard" button grammar; when it names items, its accessible name begins with the visible text and adds the item count. Its item ring is drawn on the chart canvas as a `2px`
`chartTheme.text` stroke `4px` outside the dot, with no fill and no motion, so it is a shape in the theme's ink and
never a data hue; the other points are not dimmed. The outcome of the press sits in `.coach-ai-status`.

**Local server form.** Choosing Local in the coach chat window draws one `.coach-ai-row` per step, `--space-2` within a
row and `--space-3` between rows, in the same order floating and at full screen: the provider with its presets, the base
URL with Find models, the found models, the model name, the key box, then Connect. The presets and Find models are
`.btn.btn-ghost`, and Connect is the only `.btn-primary`. The found models are a themed select across the whole row,
present only when a list was found. The key box is a `.talking-preview` with its chevron, its summary at least
`--space-6` high. While it looks, Find models is `[aria-disabled="true"]` and keeps focus. Progress and results sit in
`.coach-ai-status`, a failure in `.coach-ai-error`, and the hint in `.coach-ai-hint`.

**Header and Tools.** The top header keeps brand, the web privacy cue, the desktop Boards switcher, dataset identity and eject, web Upload (on the hosted demo, the Download Flowgauge Desktop link instead),
Appearance and native window controls under their existing gates. The sticky strip keeps the view tabs, Usage
fifth on desktop and the hosted demo, live-source chips and breakdown lens, followed by Customise, Tools, Filters and Notifications;
it is hidden until a board loads, and while Usage is shown it holds only the five view tabs.
Customise stays direct so hidden tiles can always be restored. Filters and Notifications are permanently
symbol-only; Tools keeps its readable caption at every width, including the 1180px collapse.

Tools is a native `.btn.btn-ghost.snapshot-btn.tools-btn` disclosure with the existing chevron grammar,
`aria-expanded` and `aria-controls`, using normal Tab traversal and Enter/Space activation. Its top-level
`.snapshot-panel.tools-panel` group sits outside the sticky wrapper and reuses the popup paint, radius, shadow
and motion. Its geometric width is 280px with the shared 16px viewport gutter, `--space-2` padding, and scrolling
capped below measured `--chrome-h` plus `--space-1-5` anchor gap and `--space-4` bottom clearance. Original
Snapshots, Export, Analysis settings and workflow-category controls stack left aligned with full captions and their
existing names, counts and gates. Actions use native targets at least 24px high; width and margins are scoped
to Tools.

Closed Tools is inert and `aria-hidden`; opening closes sibling header popovers and focuses the first rendered
action. Escape, outside click, focus leaving panel and trigger, and resize close it. Focus returns to Tools
only while still inside the closing panel, so outside interaction keeps its new focus. A grouped action closes
Tools before opening its existing child surface, anchored to the visible Tools trigger where applicable;
Snapshot, Export, Analysis settings and the stage editor return focus there. Analysis settings closes on keyboard Tools re-entry.
Dataset replacement, eject and Usage also close Tools. Grouped action
tips sit outside the entire Tools group;
its padding keeps their hover route alive, and closing Tools clears the tip and its accessible description.
Other tooltips retain their original placement and dismissal policy.

**Board switcher.** The desktop header's dataset group opens with a Boards trigger,
`.btn.btn-ghost.snapshot-btn.board-switcher-btn` before `#fileStatus`: the `layers` icon, the `Boards` caption, a
`.count` of the listed boards shown only when there is one, and the chevron. Its name comes from
`aria-labelledby` on the caption and the count, and its caption hides at the 1180px collapse. Its
`.snapshot-panel.board-switcher-panel` dialog sits after the Tools panel, outside the sticky wrapper, 320px wide with
the shared gutter, `--space-2` padding and the Tools scroll cap; it opens like a sibling header popover and closes on
Escape, an outside click and focus leaving it. Each board is a row of a full-width `.board-switcher-pick` row surface,
outside the button base, with `--space-2` padding, `--r-md`, a 24px minimum and `--accent-tint` on hover and focus,
and a destructive Delete at its top right. A row reads the board's name in `--fs-sm` `--fw-semibold`, then the source as
an informational `.board-switcher-source` chip beside the account, then a Project's repositories, the saved time and
any reload note, each in `--fs-xs` `--text-dim`; every line wraps anywhere. The same informational chip, reading `Sample`, sits beside the heading of the hosted demo's sample Usage view and sample Coach card, and in the hosted demo's header while the sample board is loaded, because "sample" is a fact and not a warning. The board on screen is a
`.board-switcher-current` row with `aria-current="true"`, `--selection-tint` and `--ring-selected`, reading `Showing now`;
a saved copy instead reads its saved-copy sentence, and is a `.board-switcher-pick` button while it can load fresh.
The panel's `role="status"` line is `--fs-sm` `--text-dim`, and `--bad` for an error.
After `#fileStatus`, a saved copy that can load fresh shows Try again, a `.snapshot-btn` with the `sync` drawing and
its caption, reading Trying… while an attempt runs. The outcome of an attempt shows in a `--fs-xs` `--text-dim` line
beside it, leads the button's tip, and is announced through a `.visually-hidden` `role="status"` span; the caption
hides at 1180px and the line at 700px. Below 700px the trigger shows its symbol and count only.
During a Project's startup refresh, `.file-status__stats` leads with Last synced and the saved time. Fresh card
history adds Preview until the read finishes, then the time updates and Preview clears. Offline display keeps
its Offline prefix and account. The stats tip mirrors the full text. The Board Sync line and its polite
announcement say Refreshing GitHub Project… while the button reads Trying… with `aria-disabled`. If successful
completion hides a focused retry, focus moves to the dataset stats.

**Type and Label disclosure.** The persistent `#breakdownLegend` wrapper holds a native
`.btn.btn-ghost.snapshot-btn` disclosure whose caption remains readable at 1180px: `Types · All` or
`Labels · All`, otherwise selected-of-total including zero. Its chevron follows `aria-expanded`.
The named, inert closed group enumerates all raw choices through native checkbox labels in stable order,
with 24px minimum rows, wrapping names, decorative swatches and a visible checkbox focus ring.
All/None reuse `.multi-select-actions` and `.linklike`. Choices use the existing global filters; none selected
is a valid empty view with an explicit recovery action. Label blank displays `(no label)`.

Filters drawer sections: the drawer body is a stack of `.drawer-section` blocks, each with an `h2.drawer-section__title`
(`--font-display`, `--fs-md`, `--fw-semibold`, `--text`, sentence case) and a one-sentence `.drawer-section__lead` in
`--text-dim` at `--fs-sm` that states the section's effect, `--space-1` under the heading; its controls follow on the
`--space-3` stack gap. The order is Filters (scope filters and the date range), How work is counted (delivery,
abandoned, sub-task and parent-item rules, workflow stages) and Source (actions that read the loaded data again or
replace it). A section after the first carries `border-top: 1px solid var(--border)`, `--space-4` padding-top and
`--space-5` margin-top. A section action sits right in a flex `.drawer-section__head` (baseline-aligned, title left) as
`.btn.btn-ghost`: Reset filters belongs to Filters and clears only filters, so the counting rules keep their values.
A Source action is a left-aligned `.btn.btn-ghost` whose `.drawer-section__note` (`--text-dim`, `--fs-sm`) states what it
re-reads or replaces, sits `--space-1` under its button and is the button's `aria-describedby`. Opening the drawer
reads nothing; only a click acts.

A Filters drawer `.multi-select` list shows every option at its natural height with no scroll of its own, so the
drawer body is the one scrolling region; the column filters stack in one column at every width, and option labels
wrap, breaking a long unbroken value anywhere. A list with more than 8 options starts with a `.multi-select-search`
(`type="search"`, `Search <column>` as label and placeholder, 24px minimum height) that scrolls with its list.
Typing sets `hidden` on non-matching rows and never changes `state.filters`; no match shows a `role="status"` line
in `--text-faint`. All/None act on the rows still visible.

Desktop uses a zero-padding, zero-border, relative wrapper and an absolutely positioned `.snapshot-panel`
with border-box width at most 320px, `--space-2` padding, `--r-lg` corners and `--z-popover`.
Its viewport-clamped placement reads `--space-4` gutters and bottom clearance and `--space-1-5` anchor gap;
its body scrolls inside the remaining available height. The strip's backdrop filter makes viewport-fixed
positioning unsuitable. At 700px the same wrapper moves with the lens into the existing Filters drawer,
where the same panel expands in flow. Its outer grid transitions 0fr/1fr with `--dur-base` and `--ease`,
the clip has only overflow and zero minimum height, and the inner surface holds shared popup paint,
`--space-2` padding, `--r-lg` corners and `--space-1-5` top gap. Phone visibility stays constant: the zero-height
grid and overflow clip remove closed paint and layout space,
while inert and `aria-hidden` remove closed controls from keyboard and assistive technology. Only grid rows
animate, avoiding inherited visibility transitions that would postpone native focus under reduced motion.
The global reduced-motion reset applies.

Colors describe current filtered groups only: named choices share the chart palette, present overflow choices
use Other with `In Other` and a read-only `Other (N groups)` key, and absent choices have outlined neutral
markers with `Not in current view`. The panel explains per-chart scope and keeps the many-label disclosure.
Opening focuses the first choice; selections preserve focus and scroll. Escape closes the menu before its
phone drawer, outside click and Tab exit keep the new focus, and sibling popovers, resize, drawer close and
dataset replacement dismiss it. Ordinary phone refresh never detaches its controls.

**Page structure.** One `<h1>`, the app name, sits first in `<main id="main">` and is exposed through
`.visually-hidden`, the one rule that hides text from sight while keeping it in the accessibility tree; pane titles are
`<h2>` and card titles `<h3>`. A subordinate title such as Usage’s second plot uses `<h4>` and keeps `.card-title`. The view switcher is `<nav aria-label="Dashboard view">`. The first Tab stop is the skip
link, `a.btn.btn-primary.skip-link` to `#main`, a link that wears the button base, as the hosted demo's download links do: clipped inside the sticky
chrome until focused, then top centre on `--z-local`. `main` clears the chrome with
`scroll-margin-top: var(--chrome-h, 0px)`. `tests/accessibility.spec.ts` pins the heading count, the landmark and the
keyboard path.

**Chips and badges.** Every chip, pill and badge takes its shape, surface and states from the chip grammar in
`src/style/03a-controls.css`, and a new one joins the selector list of its kind. The shape is `--space-1` by `--space-2`
padding, a `1px` `--border` edge and `--r-pill`, on `--surface-2` with `--text` ink. The kinds are informational (a
label), interactive (a button: hover strengthens the edge, keyboard focus is the global ring, disabled is
`--disabled-opacity`, toggled off is `[aria-pressed="false"]`, transparent with `--text-faint` ink, and a pressed legend chip draws its edge in `--selection-ink`, which hover still takes to `--text-dim`), removable (a
trailing remove control, `--text-faint` at rest and `--surface` with `--text` on hover) and the count badge (a
borderless pill, `--space-1` side padding, `--space-4` minimum width). A tone repaints fill, edge and ink together:
accent (`--accent-tint`, the accent at 0.3, `--accent-text`), and the verdict tones: Act (`--bad` fill and edge, `--standard-bg`
ink, the `exclamation` drawing), Watch (transparent, a `--warn-edge` border and `--warn` ink, the `warning` drawing) and steady (the
base chip with `--text-dim` ink and the `check` drawing); the drawing inside a Coach tag, a by-date mark and a
stability chip is 13px wide and high at stroke weight 2.6; a chip keyed to a percentile binds
its `--pNN-rgb` channel at 0.1 and 0.3 with its `--pNN` ink, as the age band does. The header's local and categorised
badges are the base chip with `--good` ink. The limitation chip is an interactive base chip in `--text-dim` ink with
the 13px `info` drawing at stroke weight 2.6, body type at `--fs-xs`, 24px minimum height, in a `.limit-row` that is
the last row of the tile, below the footer, and Customise hides it; it carries no tone. A Coach finding repeats its tone on its left bar: solid `--bad` for Act,
`--warn` dashed 6px drawn and 4px clear for Watch. A Coach finding's sparkline draws its primary series in the bar's
colour and its comparison or target series in `--standard-text-dim`. A Coach finding's lead row sits directly under its header and stays visible while the card is closed: the next-move `.btn.btn-ghost.coach-act` and then the limitation chip, in `.coach-lead`, a wrapping flex row with `gap: var(--space-2) var(--space-3)`, `--space-4` bottom padding and its left edge at `calc(var(--coach-viz-w) + var(--space-4))`, the body's text column, which becomes `--space-4` at 560px and below. On a Coach finding the chip sits in this row, not below a footer, and takes no `.limit-row` margin. The forecast's by-date mark is the tone's chip holding its
drawing and the visible verdict word, lettered like the Coach tag, and the figure beside it is `--bad` on Act, `--warn` on Watch and `--text` on
steady. The sample guard's `disable` icon is a `--bad` disc holding a `--standard-bg` exclamation and its `warn` icon a `--warn`
triangle. A chip's own rule adds type and
layout, and these departures: the active per-chart window chip (joined to its clear control), per-chart filter
pill and date pill use `--selection-tint` with `--selection-ink` text and edge; the distribution chips' percentile
colours; a dependency cause's `--text-dim` edge; the floating cluster count's accent edge and `--shadow-raised`; the file
chip's zero block padding around its 24px eject target; the Coach count's solid `--text` fill with `--bg` ink. `.export-chip` is a tile
surface despite its name. `tests/chip-grammar.spec.ts` pins the shape, tones and states and fails on a pill-shaped
rule outside the grammar.

**Advisory reveal.** Show and a limitation chip reveal the same way: the panel closes, the banner scrolls under the
sticky chrome, takes focus with the global ring on `:focus`, and carries a `Back to where you were` ghost action first
in its actions until the next render.

**Segmented controls.** A track of options with one selected, a sibling of the chip. The shared rule paints the track
(`--surface-2`, a `1px` `--border` edge, `--r-md`) and the option transparent with `--text-dim` ink, hover `--text`,
keyboard focus the global ring and disabled `--disabled-opacity`; the four rounded families' options take `--r-sm`,
while the SLE picker's options declare no radius, so it stays flush and square. Selected segments take `--segment-tint`
with `--selection-ink` and `--ring-selected`, including the Coach view switch. The active tab keeps a neutral
`--text` label and uses `--tab-underline`, a 2px inset bottom line. Selection marks clear 3:1 against the track.
Keyboard focus stays a separate 2px outer ring. Selected is the family's `.active` or `.is-active` class, in lockstep with `aria-pressed`. Each family keeps
its size and type. The Throughput period and moving-average, theme and scatter-view options take `--space-5` as their minimum block size, a native 24px target. The SLE picker's selected option wears its confidence colour with `--standard-bg` ink. The Usage cost trend and
daily chart switches are `.period-toggle.usage-switch` families: their options are native buttons carrying
`data-usage-option`, never `data-period`, which the Throughput period listeners select; they keep the `--space-6` minimum
height, and they hide with `hidden` when a message takes the place of the chart.

**Epics.** Keep the list in a labelled, focusable table scroll region. Its first column pairs the Layers icon, name
and key with the inspect action. Its other columns align the fixed `--space-1-5` progress track, one shared Today-based
forecast timeline and the chosen date. The progress track uses the workflow channels and hides empty segments.
The forecast shows the 50% to 95% band in confidence ink where available and marks the selected confidence only
when it has a date. Waiting, last-child and delivered rows use text with an icon. Date pills and status filters reuse
the filter-pill shape, with `--selection-ink` and `--selection-tint` for pressed filters. The confidence switch uses
the period-toggle track. Labels use UI type, and numbers use tabular figures. Print gives the table its full width and
shows every row.

The Epic Inspector uses the shared detail panel with Progress, Finish forecast and Children cards. Include all
four child filters and show zero counts. Forecast confidence takes native button cards in the segmented track,
with the selected edge, confidence-coloured labels and no selected tint, which would take those labels below text
contrast. Give all controls at least the `--space-5` hit area. The three sections stay in the panel's vertical body
scroll at phone width. Carry focus by the invoked control through a refresh, then return it to the original Epic
action when closing.

**Appearance note.** `.appearance-note` is the line under the theme toggle that says which look is showing. It takes
`--fs-sm` and `--text-dim` with zero margin, and stays hidden unless the desktop app reports Omarchy.

**Labels.** Uppercase labels share one grammar in `src/style/03-colour-blind-and-base.css`: three grouped rules, each
declaring only `text-transform: uppercase` and its `letter-spacing`, wide at `0.15em`, regular at `0.1em` and tight at
`0.08em`. A label's own rule keeps its family, size, weight and colour. A new label joins the selector list of the
sibling it sits beside, regular when it has none. Sentence-case text nested in a label resets with
`text-transform: none`. Tracking on text that is not uppercase is outside the grammar. `scripts/lib/design-tokens.test.mjs`
pins it: `uppercase lives only in the label grammar, on three trackings`.

**Card type roles.** A card's figure, label and caption each take one type role from three grouped rules in
`src/style/03-colour-blind-and-base.css`, the same on every card. The figure is `--font-display` at `--fs-3xl`, `--fw-semibold`,
`--lh-none`, `-0.02em` tracking, tabular lining numerals, `--text`. The label is `--font-ui` at `--fs-xs`,
`--fw-medium`, `--lh-snug`, sentence case with no tracking, `--text-dim`. The caption is `--font-ui` at `--fs-sm`,
`--fw-regular`, `--lh-snug`, `--text-dim`. A new card part joins the selector list of its role and declares no family,
size, weight, line height, case or tracking of its own; its own rule keeps layout. A percentile or confidence colour stays a modifier on
the member. Stacked parts sit `--space-0-5` apart, from a second pair of grouped rules or the headline strip's slot
gap; a figure and caption set on one line (the chart takeaway, a forecast row, the count in a card header) keep their
row layout. Departures that stay with their tile: the Service Level Expectation label (`--accent-text`,
`--fw-semibold`), unavailable prose in the strip, and text nested inside a figure or caption. Card titles and
subtitles, structural dividers in the label grammar, distribution marks, list rows and canvas text are outside the
roles. `tests/design-tokens.spec.ts` pins them: `card figures, labels and captions each compute one type role on every
card` and `stacked card parts sit one slot gap apart on every card`.

**Empty cards.** A card with nothing to show collapses to one short paragraph, `<p class="card-empty">`: what is empty
(in `<strong>` when it is its own sentence), why, then the next action, following the copy tiers. It is `--font-ui` at
`--fs-base`, `--lh-normal`, `--text-dim`, capped at `--prose-max-w`, with the lead in `--text`. The card takes its content height:
a `.card` holding a `.card-empty` or a `.cycle-unavailable` sets `align-self: start`, and a quality cluster chart cell
holding a `.card-empty` drops its minimum height and stops stretching. Every chart collapses through
`renderEmpty(name, ctx, { lead, rest })`: it destroys the chart, hides the chart holder and writes the message as the
holder's next sibling, as text and never markup. `upsertChart` shows the holder and removes the message when the chart
is next mounted, on the same canvas. When both charts of a Lead Time or Cycle Time card are empty, one message spans the
card. A Monte Carlo result chart with no forecast hides its holder through `collapseChart` and adds no message, because
its result row or the forecast notice already says why. The Cycle Time card's unavailable state is the one exception of
form, not of height: when the metric cannot be computed it keeps a heading and two paragraphs (`.cycle-unavailable`),
because that copy carries emphasis and per-board figures, and it sits at content height like every other empty card. A
subtitle that states a figure is cleared while its card is empty, because the message states it; a subtitle that is a
definition stays. `tests/chart-lifecycle.spec.ts`, `tests/waste-card-pairing.spec.ts`,
`tests/quality-signals.spec.ts` and `tests/predictability-metrics.spec.ts` pin the pattern.

**Chart list route.** A canvas mark takes no focus, so every chart whose marks open a drill-in carries a List button,
the keyboard and touch route to the same panel. It is a `.btn.btn-ghost.chart-list-btn` at the end of the card's
`.card-header-controls`, or at the end of the chart's title row where the chart has no card header, as on the Open bug
backlog by status. Its visible text names what it lists (List items, List periods, List weeks, List statuses) and its `aria-label`
is that text, then " in ", then the chart's title. `.chart-list-btn` gives it a native 24px target and keeps it in
sentence case inside an uppercase title row. The renderer sets its `onclick` and its `hidden`: it is hidden whenever
the chart shows its empty state. The panel uses `renderListPanel` in chart order, with one row per item or period.
Choosing a row opens the same detail as clicking the corresponding mark. `tests/period-drilldown.spec.ts`,
`tests/quality-cluster-drilldown.spec.ts` and `tests/scatter-clustering.spec.ts` pin the route.

In Usage, the daily Cost trend uses the existing View data disclosure as its chart list route. Native date buttons in that table open the same dated session list as the chart columns. Week and Month keep plain dates.

**Connect panel notice.** A saved sign-in message is a `.page-banner` inside `.live-credential-notice`, under the panel
heading, at `--fs-base` with the action on its own line. A failed status adds `.live-credential-failed`, which colours
the icon and message `--bad`; any other status is `.info`. Over a Jira board, a failed save or cleanup and a rejected
Connect with Jira sign-in show in the small reason card, `#liveRefreshDock` with `#liveRefreshReason`; no other
dashboard shows either.

**Error banner.** A failure the reader needs to act on or know about is an `.error-banner`, built by `showError`, at the
top of `#main`: a `role="alert"` row holding `.error-banner-message` and a `.btn.btn-icon.error-banner-dismiss` close
button labelled "Dismiss error". It stays until the reader dismisses it, never on a timer, and a repeated message
replaces the earlier banner rather than stacking. Dismissing a banner that holds focus moves focus to the next banner's
dismiss button. Use it for errors only; a notice that can wait belongs in the notifications tray.

**Percentile lines on small data.** Every percentile line is drawn at its true value in its own colour; only labels
merge. Lines drawn closer than `PCTILE_MERGE_GAP` (half of `PCTILE_LABEL_ROW`, the 13px label row) share one label
naming the span and the value range: `50–95th` over `4.0–4.2d` in a chart gutter, `50–` over `95th` where the gutter
holds ranks only, and `4.0–4.2d` over `50–95%` above a histogram. The label takes the colour of its highest
percentile. `groupCloseBands`, `pctileRangeText` and `pctileGroupRows` in `src/script/18c-time-charts.js` own the
rule; a chart that draws percentile lines calls them and never formats a merged label itself. Gutter labels stand at
least one row pitch apart, and above the phone turn the Aging gutter starts below its fixed rows (the clamped labels and
the `calendar age` key). At the 700px turn the Aging gutter holds ranks only, reserved by `scatterLabelNeeds(...).rank`
at build and in its `resize` hook, with no clamped label or calendar-age key on the canvas. The `ul.aging-band-key`
under the chart carries them instead: each band label, with its ↑ where it is clamped, in its `--pNN` ink, then the
8px calendar circle (`--chart-neutral-soft-rgb` at 0.5, a 1px `--chart-neutral-rgb` edge) and `calendar age` in
`--text-dim`, in `--font-mono`, `--fs-sm` and `--fw-semibold`, `--space-1` and `--space-3` apart and
`--space-2` below the chart. Histogram labels take the lowest row in which their measured text is clear
(`assignClearRows`). A merged value row can be wider than any single label, so the scatter gutter measurement includes
the merged rows of every band pair (`pctileMergedRows`). `tests/scatter-clustering.spec.ts` pins the rule.

**Flow bars.** Bugs opened versus closed, Abandoned over time and Deployment Frequency keep the 280px `.chart-wrap` as a
`.flow-bar-frame`, with a dedicated `.flow-bar-viewport > .flow-bar-plot > canvas`. The frame uses a column
flex layout and `--space-1` gaps; its quality-cell override disables stretching. Hidden frames stay hidden.
The viewport is a named, keyboard-focusable region with native horizontal scrolling and the global focus ring;
its grid has `minmax(0,1fr)` columns and rows. The plot is relatively positioned at full width and height,
with minimum width derived from 16 CSS pixels per plotted period plus 128px for axes. The backing pixel ratio
is capped at 2. Every non-zero interactive bar remains at least 4px wide. A changed period or axis starts at
the left; the same axis retains its native scroll position through appearance changes and tab returns.

In Weekly mode the stationary Bugs legend uses `.btn.btn-ghost` at `--fs-xs`, with `--space-1` gaps and
10px `.flow-bar-swatch` squares with `--r-xs` corners. Swatches read `--chart-opened` for Opened and `--chart-closed` for
Closed. Each button projects its chart series visibility through `aria-pressed`; hidden series have a
struck-through label. The stationary `.flow-bar-hint` reads “Wide date ranges scroll horizontally. Focus the
chart and use Left or Right Arrow, or drag the scrollbar.” It is `--font-ui`, `--fs-xs`, `--lh-snug`,
`--text-dim`, with zero margin.

Deployment Frequency draws one data-blue series with no legend: `chartAccentRgba(0.75)` fill and a `chartAccentHex()`
border, with partial weeks faded to `chartAccentRgba(0.30)`, the Throughput partial-period fade. The Usage cost trend fades a week or month only partly inside its range the same way,
`chartAccentRgba(0.30)` with the same border; a `.usage-partial-swatch` key in its notes row explains the fade, and each partial row of its table carries the word `Partial`.

Print fits every currently plotted bucket to the card as a full-range overview. It preserves counts, period,
hidden-series choices and truncation disclosures; the interactive four-pixel minimum does not apply on paper.
The screen hint hides and `.flow-bar-print-note`, with the same type and spacing, reads “Full-range overview.
For individual daily bars in dense charts, use the interactive dashboard.” Quality says “individual weeks” in
place of “individual daily bars”. The frame avoids page breaks. Its viewport permits visible overflow and the plot temporarily drops its minimum width. The media hooks stop
each visible chart's morph, resize it synchronously and draw without animation before printing and after
returning to screen. Screen restores the wider plot at the start. Abandoned PNG export keeps the whole backing
canvas at any scroll position; Bugs has no image export.

**Usage progress.** While Usage reads the file, figures or pull requests, show a `--space-4` ring beside the
title with a `--space-2` gap. Show the same ring while a refresh runs behind figures already on screen; those figures
keep full opacity and stay usable. Use a `--space-0-5` stroke in `--accent-text` with one open edge. Rotate it once per
`--dur-sweep` using `--ease` and keep it still under reduced motion. Behind those figures the ring turns four times and
then stays still, because the wait can last minutes beside content the reader is using. The live status text names the
work, so hide the ring from assistive technology.

**Usage top figures.** The four headline cards read a figure of 1,000 or more rounded, and the rounded figure is the trigger of its exact value: a `.linklike.usage-exact` button with a dotted underline in `--text-faint` at rest and `--text` on hover, the figure's own type and colour, a 24px minimum target and the global focus ring. Its tip and accessible name carry the exact value, prefixed At least for a lower-bound figure; the ≥ marker stays outside the trigger. Below 1,000 a figure is written as it is, with no trigger. The average cost per day is a `.usage-average-cost` caption under the cost figure, in the caption role with its amount in `--text`. Each top tile's daily line (`.usage-trend`) is `--accent-4` with no fill, dots or baseline: one point per calendar day, zero on a day without usage, and a break on a day with only unpriced Turns, which a note under the line explains. A tile with no line says why in a `.usage-trend-note` caption in its place: a range under three days, a range past the day-by-day limit, or nothing to plot, including a wholly unpriced cost. Under each figure, one slot gap below it and above the average cost, a `.usage-change` caption gives the figure's change on the period of the same length before the picked range, under the same filters, in words: its phrase (`.usage-change-amount`: Up 28%, Down less than 1%, Same) in `--text`, the rest in `--text-dim`, and the previous figure (`.usage-change-from`), rounded as a top figure is with no exact-value trigger and behind ≥ when a lower bound, kept on one line. A change has no verdict, so it carries no state colour, arrow or icon. A tile with no change says why in the same caption, a previous period the usage file reaches only partly included, and All time draws none. One `#usageChangeBasis` line (`.usage-view-sub`) under the tiles names that period's dates, its data-quality counts and that today counts so far, or why no change shows. The cards run four across on the Usage tile grid, two at 1100px and one at 560px. Each card is a `.usage-kpi` holding a `.kpi` and, as its sibling because the `.kpi` clips its overflow, a `.usage-kpi-pop` popover (`role="tooltip"`, the shared popup surface, `--z-tip`) with its exact breakdown as one `.usage-kpi-table`, a `.usage-kpi-more` icon button in the label naming it through `aria-describedby`, and a scrolling `.usage-kpi-pop-body` that is a keyboard stop. The popover is `display: none` at rest, opens on hover or focus of its card, and Escape hides it, moving focus from inside it to the card's `.usage-kpi-more` button. It sits `--space-2` from the card, aligned to its left edge on the left cards and its right edge on the others (the whole width at one column), bridged by a `::before` so the pointer reaches it, and flips above the card when the room below is short and the room above larger (`data-above`); its height is held to the room on that side (`--usage-kpi-room`) and the table scrolls inside it. A cost card without a read says why in its place, and an empty selection paints four cards valued No usage with no popover button.

Branch, Repository paths, a day’s sessions, a session’s Turns and the Cost trend and allowance data tables show 100 items, then a `.usage-more` block: a `.usage-view-sub` status line with `role="status"` that stays mounted while it changes, and a `.btn-ghost` Show more button that is `aria-disabled` while loading and removed once every item is shown.

**Usage tables.** A lower-bound amount carries the marker ≥ before it (`.usage-lower-bound`), announced "At least"
through `.visually-hidden`, in the amount's own type and colour. Missing output, unreported cache fields and unpriced
Turns each make a sum a lower bound; unpriced Turns alone never make a priced-Turn mean one, and a cost with no priced
Turn reads Unpriced with no marker. When rows have incomplete figures, the table caption holds one native disclosure,
`.usage-reasons`, "Why some figures are incomplete". It names only the reasons its rows hold. Its paragraphs wrap at the scroll
wrapper's visible width (`container-type: inline-size` on `.usage-table-wrap`), as do the caption's own lines, which stay
at the wrapper's left edge when the table scrolls sideways. The view's counts sit in
one summary line, `#usageQuality`, in Pricing & data. Expand the line for the full explanation when figures are incomplete. The equivalent-cost
label shows once per card in the page text: in the card header, the Equivalent cost tile's caption, the cost trend's card
subtitle, or Cost by model's View data table caption; Cost by model also draws it as a Chart.js subtitle in its canvas,
which its copied image carries. A partial period's row header carries `.usage-period-partial`,
a block that joins the caption role, so the mark sits under the period name. `.usage-chart-notes` is the cost trend's row
of short notes under the plot; it joins the caption role, wraps with `--space-1` and `--space-3` gaps and hides itself when
empty. Each note is a `.usage-chart-note`, and an opened `.usage-reasons` takes the full row. The trend's full note lines
are not on the canvas; `chartExportCanvas` draws them beneath the plot only in the exported image.
Disclosure summaries keep the credential disclosure's fit-content summary, 24px minimum target, muted text and global keyboard focus ring.
Independent quality counts use neutral `--text` and may overlap.

**Usage comparison waterfall.** Use the existing card title, caption and empty-state patterns, with `--surface`
and `--border` on the card. The plot keeps the standard chart palette in Omarchy. Use `--standard-surface` behind
the marks, `--standard-text` for the solid total bars, `rgb(var(--accent-4-rgb))` for the floating repository bars,
`--standard-text-dim` for the level connectors and `--standard-border` for the decorative guides. Page labels and
captions use themed text and tabular amounts. Read left to right in document order from the dated Comparison period
total, through the signed steps and connectors, to the dated Selected period total. Use one scale from zero to
the highest running level, labelled at zero, midpoint and maximum. A flat scale has one zero label.

Reuse the flow-bar viewport pattern with an accessible name, `tabindex="0"`, native horizontal scrolling and
the global focus ring. The scroll hint sits outside the viewport. Columns fill the available width with a 112
CSS pixel minimum. Full labels wrap, including unbroken names. Each repository step uses native `details` with
its bar, full label and signed amount or status in the `summary`. Give the summary a target of at least 24 by 24
CSS pixels and the global focus ring. Click, Enter and Space toggle the inline detail, which gives both period
amounts or their data status. Keep the marks static, escape text placed in markup and interpolate only finite
numeric geometry into style attributes.

**Usage Token flow.** Overview’s Token flow card follows the takeaway strip. It draws recorded tokens from each tool
to Merged PRs, In-flight PRs, Main / coordinator, Unlinked branches and Other using the held pull request read.
The wide plot uses `--usage-flow-height` (220px), `--usage-flow-surface`, `--space-3` insets and endpoint width,
and `--space-4` node gaps. Both stacks share one token-to-thickness scale. Source totals sit with their direct
labels. Destination totals show where the run has room. Endpoint labels use plot ink and a surface-colour outline
for legibility over ribbons.

A wide plot places each native flow button over its proportional ribbon with a same-document SVG clip path. Hover or
keyboard focus singles out one ribbon and its endpoints, and shows its route, count and share of source in a
pointer-adjacent or keyboard-anchored popover. The popover uses `--r-md` and `--shadow-raised`, stays within the plot,
and remains visible as the pointer moves into it. Escape dismisses inspection. Keyboard focus outlines the ribbon in plot ink.
The button name carries the full route and exact recorded count with the Usage lower-bound treatment where needed.
Its accessible description gives the share of source.

If a ribbon has no pointer area or the sources cannot be labelled, show the controls as full-size `.btn.btn-ghost`
rows with exact counts, wrapping route names and outcome swatches. At 700px and below or with a coarse or absent
pointer, use a single column of buttons with outcome-coloured tracks scaled to the recorded token total.
The plot and controls have no animation.

Merged PRs takes `--usage-flow-text`, In-flight PRs and Main /
coordinator `--usage-flow-muted`, and Unlinked branches, Other and each Other reason `--usage-flow-unknown`, on nodes,
swatches and list tracks. Each source label adds its cost and share of recorded tokens. The plot grows past
`--usage-flow-height` so each destination keeps a `--space-7` slot, and a destination label wraps within it. A
transparent `.usage-flow-pick` button over each source node and label, and each flow button, filters the view to that
tool, or clears the filter when it is the filtered tool; both keep the global focus ring, and the picks are absent from
the list. The heading row's controls hold a `.btn.btn-ghost` Filtered badge that clears the Tool filter and the Show
Other reasons toggle, which expands Other into its reasons inside the card. A list-mode button shows the lower-bound ≥
mark alone, since its name already says "at least". Without a read the card offers Pick a repository or Refresh pull requests now.

**Usage daily chart.** Overview's daily chart follows Token flow: a full-width chart card titled Daily cost and merged PRs
with its switch in the header controls, its notes row (`.usage-chart-notes`) and a closed View data disclosure. Each tool
is a stacked bar per day of the range in its Token flow ink (`--usage-flow-claude`, `--usage-flow-codex`,
`--usage-flow-antigravity`, and `--usage-flow-unknown` for a tool with no name here), with a solid border; the merged
pull request line is `--standard-text` on a right-hand whole-number axis, drawn only from a held read. On Cost, a day that
is only a lower bound fills at 0.30 alpha beside its solid border, the cost trend's partial fade, and the notes row says
so. A day a tool has no Turn on is a gap, reading No Turns in the table and tooltip. A chart that cannot draw says why
in its place and the table body holds the same words.

**Usage largest sessions.** The list is one Usage table in the table-scroll wrapper with the columns First Turn,
Work items, Tool, Repository, Turns, Recorded tokens and Equivalent cost. Work items holds one `.usage-chip` per
reference, `#N` for a reference ending `#<digits>` and any other as written, or one None chip. Tool holds one
`.usage-tool-pill` per runtime: the `.usage-chip` look with a `--space-2` `.usage-pr-key-mark` before the label, taking
the pull request key's shape and ink from a fixed map of runtime keys (circle Claude Code, square Codex, triangle
Antigravity, the muted single-tool circle for any other). Chips and pills wrap in `.usage-session-tags`; neither takes
`--r-pill`, so both stay outside the chip grammar's selector list. A row's First Turn is a `.btn.btn-ghost`
`.usage-session-toggle` with a `chevron-right` drawing that turns a quarter while `aria-expanded` is true; it carries its
index in the shown list, never the session id. Pressing it opens the session as `tr#usageSessionDetail.usage-session-detail`
directly below its row, one cell across every column, and pressing it again closes it; no modal and no back control,
and focus stays on the row's button. The detail holds the heading, the session id, the total, the Turn timeline and the
three breakdown tables. An open session with no row to open below says why in `.usage-session-gone` above the table,
with a Close session ghost button. Back to Cost trend shows in the card header whenever a day's sessions are listed.

**Usage session Turn timeline.** Tokens by Turn follows the session total and precedes its three breakdown
tables. A wrapping key with Flow bar swatches names Input, Cache read, Cache write and Output in that order.
The same four classes stack bottom to top in `--bd-1-rgb` through `--bd-4-rgb`, on the matched
`--usage-flow-surface` and `--usage-flow-text` pair for the current appearance. Equal-width Turn columns share one
labelled zero-to-peak scale sized by `--usage-turn-stack-height`, half of `--usage-flow-height`. A flat scale shows
zero. Each column reserves a line for Model change. Turn slots grow equally to fill the plot, with an 80px minimum
for long timelines. The scale stays sticky at the leading edge of the scrolling plot.

Reuse the Flow bar viewport for native horizontal scrolling. The wrapper adds no Tab stop. Each column is a
label at least `--space-5` wide and high with a native radio, so Tab reaches the checked Turn and arrow keys select
and reveal adjacent Turns. Its visible number is underlined when selected. The focus outline uses the existing
focus geometry and the plot ink. The caption, key and Turn details stay outside the scroller. Turn details
use the card border and a wrapping definition grid with tabular amounts, including written recording statuses.
The selected Turn's time, model and counts update in a polite live region. The plot has no animation.

**Usage cost per merged pull request.** Before coverage, a `.usage-pr-summary` definition list wraps term and value pairs
with `--space-2` block and `--space-5` inline gaps and `--space-3` below. Terms use `--fs-sm` and `--text-dim`;
values use `--text` and tabular numerals. The first two values use `--fs-lg` and `--fw-semibold`, the rest
`--fs-base` and `--fw-medium`. Thin samples use `.usage-view-empty`. Caveats use `.usage-view-sub`.
The two columns of `.usage-pr-plots` stack at 1100px and below. Cost per Merged PR (`<h3>`) plots each priced
merge at its merge instant and Equivalent cost. Cycle Time vs Equivalent Cost (`<h4>`) plots the same requests at
their hours from creation to merge. Both headings use `.card-title`. Each standard-height
`.chart-wrap` sits in a `.usage-pr-plot` on `--standard-surface` with `--space-3` clearance for targets near its edges.
Both use the time scatter's grid and type and a zero-based Equivalent cost (USD) axis; the first has a local Merge date
axis, the second a zero-based Cycle time (hours) axis. On the first, the 50th and 85th percentile lines use dashed
strokes in the text-grade percentile colours, with rank labels where the gutter fits. The summary names both values.
With five or more priced pull requests the cycle plot draws dashed `[4, 4]` lines in the 50th percentile colour at the
median cycle time and the median cost, beneath the marks, and a notes line names both medians. Two `.usage-pr-corner`
spans in `--fs-xs` and `--standard-text-dim`, "Fast & lean" from the bottom-left and "Slow & costly" from the top-right, then
step 4px along the chart area's edges up to the median lines until each box meets no mark's box and not the other; a
span with no clear position is hidden.
The wrapping `.usage-pr-key` appears before the plots. It pairs a circle in `--usage-flow-claude` with Claude Code, a
square in `--usage-flow-codex` with Codex, a triangle in `--usage-flow-antigravity` with Antigravity, a filled circle
in `--usage-flow-muted` with Single tool, and the same circle ringed in `--usage-flow-muted` by a `box-shadow` with
Multi-tool. The key adds a neutral hollow circle when a cost is a lower bound. The canvas marks take their primary
tool's shape and ink, about `--space-3` across, with 2px outlines and transparent interiors for lower bounds. A pull
request with more than one tool carries a halo of radius 8.5px and stroke 2px, split into equal arcs in the
participating tools’ colours.

A transparent native `.btn.btn-icon.usage-pr-dot` keeps a 24px box (`--space-5`) with the global focus ring
and shared hoverable `data-icon-tip`. The button and tip name the request and cost, plus cycle time on the
cycle plot. On every draw and resize centre each target and halo on the mark’s continuous Chart.js coordinates.
Coincident marks share a centre and keep separate keyboard stops. Hovering a point shows `--ring-hover` on
both its marks without changing the inspector. Leaving the point clears the hover and keeps the pinned selection.

The closed `View plotted pull requests` disclosure precedes the plots. Each full-width
`.btn.btn-ghost` inside lists the date, title, cost and tools, wraps long text, and provides the same action as a mark.
Every route selects the request: its dots, row and Inspector show it, and focus stays where it was. The routes are a
mark on either plot, its list entry, a quick pick, and a row's `button.linklike.usage-pr-inspect`, which sits after the
row's link, reads "Inspect" with a visually hidden number, and is pressed for the selected request; a click on the row
outside the link selects it too. The selected request's marks on both plots take `aria-pressed="true"` and the
`--ring-selected` ring, and its row takes `--selection-tint`. A focused row without selection keeps `--accent-tint`, and a hovered dot uses `--ring-hover`.
When search or the percentile filter hides the selected row, a spanning row header shows the link and reason within the visible table width.
The full-width Inspector sits below both plots and above the table when a merged request has matched usage. It is a region in a 1px `--border` box with `--r-md` corners and
`--space-3` padding. Its quick picks are `.btn.btn-ghost.usage-pr-pick` buttons, Highest cost, Fastest and Latest, each
naming its number and dropped when an earlier pick names the same request; a pressed pick takes `--ring-selected`.
Empty, it says how to pick a request. Filled, a `<p>` holds the request's link beside the hint "Esc to close" and a
`.btn.btn-ghost` "Close inspector", then a `dl` of quiet `--text-dim` terms in a grid of 7 columns, 4 at 1100px and 2 at
560px and below; a figure that cannot be computed says why in its place. Escape in the cost card or the tables, or the
close button, clears the selection and returns focus to the control that made it or, if unavailable, to the first plot title. A visually hidden polite status line
says what the Inspector now shows.
The plots’ notes distinguish matched Turns up to each merge from unmatched Turns in the selected range.
Show the matching reasons under Why Turns matched no pull request and incomplete figures in the shared reason disclosure. Each empty state uses a `.usage-view-empty` line that names the next step.

**Merged Pull Requests.** The table and Inspector share all merges with matched usage in the selected merge range.
An all-unpriced merge has an Unpriced row and no plotted mark. Search pull requests (`#usagePrSearch`) matches
title, number or tool. Show above 85th percentile combines with the search. A `role="status"` line gives the
filtered count. Both filters leave the summary and plots intact.
Under Equivalent cost, a cost above zero draws a bar as wide as its share of the costliest row shown, in data blue,
or in the percentile amber beside its "Above 85th percentile" label. An Unpriced or zero-cost row draws none.

A sortable column head holds a `button.linklike.usage-sort` with `data-usage-sort` inside its `th`, in the head's own
type, `--text-faint` with a 1px dotted underline at rest, `--text` on hover, and a 24px minimum target. Only the active
column's `th` carries `aria-sort`; its button reads `--text` with no underline and shows the order as one `arrow-up`
drawing, turned 180 degrees for descending. An inactive head keeps the arrow's space, hidden, so columns do not shift. On a
left-aligned head the arrow stands before the label and on a numeric head after it. A table with nothing to sort keeps
plain heads.

**Usage filters.** Align Repository, Branch and Compare in `.usage-scope-fields`, with the same single-line height
as the Range controls. Branch is one editable `#usageBranch` combobox with a scrollable `.usage-repo-panel` holding
a listbox, status and paging. The input keeps focus while the arrow keys move `aria-activedescendant`.
The active `.board-switcher-pick` takes `--selection-tint` and `--ring-selected`. Typing narrows the list. Click or
Enter applies an option. Escape or leaving the picker restores the committed value. All branches clears it.

Compare uses a native select. Its selected label wraps in the `aria-hidden` text layer `#usageCompareValue`
in `--font-mono` at `--fs-md`. Show the previous period as `Previous 30d (Jul 17 – Aug 15)` for a 30-day range
starting August 16. Custom labels show both periods, A for Compare start and Compare end, B for the selected range.
Update both labels when the dates change. For All time, show Previous period unavailable and Custom period unavailable.

**Weekly subscription allowance.** Reuse the full-width Usage chart card, its notes row and the closed
View data disclosure with a named Usage table. The card names its Range and Tool scope. Missing observation
days leave gaps in the daily bars and have no table row. Use opaque `chartAccentHex()` for the standard chart
accent fill and border, with a 1px dashed 100% line in standard chart text ink (6px drawn, 4px clear). The zero-based
percentage axis extends to show any readings above 100%. The visible notes name limit days and explain gaps.
The data table shows the exact daily peak, reported reset times in local time, and limit status.

**Usage page.** Source order sets the page and keyboard order at every width. Start with the shared filters,
sub-view switch and four figures, then the comparison waterfall and table when enabled. The `usageSubviews`
switch sets `#usageView[data-subview]` in memory. Each root names its sub-view with `data-usage-subview`.
The rules in `04b-usage.css` show only the selected sub-view.

- Overview holds the takeaway strip, Token flow, daily chart, Weekly subscription allowance and Cost trend.
- Delivery & PRs holds the paired plots, their inspector and Merged Pull Requests.
- Activity & Details holds Weekday × Hour Activity and Cost by model in `#usageActivityTop`, then Largest sessions.
  The heatmap card has a Quiet to Peak key and busiest-hour caption. Its `.flow-bar-viewport` scrolls when narrow.

For a selected repository, place the GitHub disclosure (`#usageGithubDetails`) beside Refresh pull requests.
Keep Pricing & data (`#usagePricingBtn`, a ghost button with the `info` icon) at the right edge in every sub-view.
Its `#usagePricingPop` dialog sits on `--z-popover` below the sub-nav, with `--space-3` padding, `--r-lg` corners,
a maximum width of 560px and vertical scrolling at 50vh. It remains mounted when results change. Open it with
focus on Data & privacy. Native disclosures start closed.

| Disclosure | Contents |
|---|---|
| Data & privacy | Folder and name fields, Regenerate usage file, Pause tracking and the last run’s status in `#usageSettings` |
| Repository paths | Paths for All repositories when results are available |
| Quality counts | Reasons for incomplete figures, when present |
| Token and pricing notes | Notes for the displayed results, hidden when empty |
| Price sources | Plain-text addresses below the price-list dates |
| Export usage | Export usage file (JSONL) and, when the store has Turns, Export filtered Turns (CSV) |
| Exact output counts from Claude Code telemetry | Settings, copy button and privacy warning. Listener status sits outside the disclosure |
| Delete usage data | The delete button, confirmation with initial focus on Cancel, and result |

Pause tracking is a `.btn-ghost` with `role="switch"`, pressed while Recording is paused and hidden until the usage
file starts. It shares `#usageDataStatus` with the exports. A notice or failure without figures hides `#usageDataActions`
and leaves settings and deletion in reach. Escape cancels an open confirmation before it closes the popup. Closing
by Escape, outside click or focus leaving the popup and trigger returns focus to the trigger if it was inside.

**Usage takeaway and charts.** The takeaway strip is one `.usage-takeaway` sentence in `--fs-base` and `--text`: the merged token share (only from a held pull request read) and the peak day, joined by a semicolon, with an Inspect merged PRs ghost button that opens Delivery & PRs. The words sit in `.usage-takeaway-text`; when they state a dollar figure, one `.usage-cost-label` follows them, and a message that only gives a reason carries none. `.talking-preview` summaries in the view keep the `--space-6`
minimum height. No chart canvas sits inside a closed disclosure. The cost trend's View data disclosure is a
`.talking-preview` under its notes row, closed by default. Cost by model keeps the 280px holder as its floor and grows it to 176px plus, for each model, its tick's lines at Chart.js's 1.2 line height and 8px. Each tick wraps the model name after a hyphen, underscore, dot, slash or space, or inside a part too long for a line, into the room Chart.js leaves left of the plot, with no label skipped, so no name is cropped, then adds one money line: the model's equivalent cost, behind ≥ when a lower bound, and its share of the models' cost, as the Equivalent cost popover gives them. Its hover tip (`#usageCostByModelTip`) is HTML on the shared popup surface, hidden from assistive technology: the model and its money line, then a `.usage-kpi-table` of each token class with a `.usage-kpi-dot` in that class's bar colour and its cost and share in tabular columns. Its View data disclosure holds the same figures as a table, whose caption carries the equivalent-cost label and whose model names stay on one line, scrolling inside the table when longer than its room. The view paints its filters and top figures first and the sections below them one at a time after, holding `aria-busy="true"` on `#usageView` until the last has painted. Usage is the desktop's fifth view tab and has no Close: the sticky chrome is the view's one sticky bar and the view's title scrolls with the page.

**Icons.** A control's icon is a drawing, never a text symbol, because a symbol's shape depends on the operating
system's fonts. Each control glyph lives once, as a `<symbol>` with the id `icon-NAME` on a 24 by 24 grid, in the sprite
that opens `<body>` in `src/shell/03-shell.html`, and holds geometry only; the solid half of `contrast` is the one part that carries its
own fill and no stroke, because `.icon` draws none. A control shows it with
`<svg class="icon" aria-hidden="true"><use href="#icon-NAME"/></svg>`;
script writes that markup by calling `icon(name, size)` in `src/script/20-helpers.js` with literal arguments.
`.icon` owns the look: no fill, a `currentColor` stroke of weight 2 with round caps and joins, and no pointer
events, so a click lands on the control. Control glyphs come in two sizes, both in `em` of the host: `1.2em` by default,
where the icon is the control, and `1em` (`.icon-sm`, `icon(name, 'sm')`) inside a control whose site rule fixes a
compact box and beside a line of text. An icon's parent is a flex container or a flex item. Every icon is
decorative and hidden from assistive technology by its own markup; the control's name is its `aria-label` or its
visible label. A disclosure shows that it is open by turning its one drawing in CSS from its own attribute
(`aria-expanded`, `open`), never by swapping markup in script. A copy control is the one exception to one drawing
per control: it replaces its drawing with `check` for a moment to confirm the copy. The drawings are `close`,
`arrow-left`, `arrow-right`, `arrow-up`, `arrow-down`, `chevron-down`, `chevron-right`, `grip`, `gear`, `check`,
`lock`, `upload`, `download`, `contrast`, `grid`, `filter`, `bell`, `archive`, `table`, `document`,
`play`, `bar-chart`, `minus`, `square`, `copy`, `eject` and `chat` for controls, and `warning`, `exclamation`, `info`, `layers`, `layers-two`,
`sync`, `off-board`, `trend-up`, `clock`, `history` and `clipboard-list` for banners and verdict badges: arrows move,
chevrons disclose, the grip marks a drag handle, and a sort head's `arrow-up` turns for descending. A banner draws its icon inside `.pb-icon`, which sets the tone
colour. A new control uses one of them, and a new drawing joins the sprite, never a control's markup. The view tabs draw
`clock`, `warning`, `trend-up`, `chat` and, on desktop, `bar-chart` at `1em` before their labels. The info
button's letter is type, under Pointer targets above.

Official third-party connector marks are decorative beside the connector's visible name. The Jira and GitHub marks
live once in the sprite as `jira-mark` and `github-mark`, using their original viewBoxes and fill artwork. All
connector marks, including the reused Usage `bar-chart` control glyph, are 16px in tabs and 20px in headings.

A new control extends the closest existing class in its family rather than starting a new one; a new family is a
decision for the owner.

**Headline figures.** `#kpiRow` is one native horizontal scroller across all dashboard views, with
Previous figures and Next figures ghost buttons. It follows DOM order, preserving clusters and each tile once.
Each view opens with its question (eyebrow, heading and lede of the active tab) above the strip, with the Previous and Next buttons in the same row, bottom-aligned to the right.
The opening is as wide as the largest whole number of card pitches (`--kpi-tile` plus `--space-3`) that fits, so the strip ends on a card edge under the buttons; `--kpi-tile` is the one card width, 200px. An engine without CSS `round()` keeps the full width and the pages still hold only whole cards. Only a page's first card snaps, and a card that would cross a page's right edge opens the next page (`paginateHeadlineStrip` in `src/script/13c-headline-tiles.js`, which runs on every render and every strip resize), so Previous, Next, the arrow keys and swiping move one page of whole cards.
Number cards are 200px wide and 144px high in reading mode, and 164px high (one extra chip row)
in every standard card of the strip while any card carries a limitation chip. Four fixed geometry slots are 32px for the label,
32px for the figure, 18px for one context line and 24px for the footer. The context slot uses a concise, data-aware
caption. Keep the statistical qualifier on the face, including 85th percentile for Lead and Cycle and Median for
Wait; compact trend deltas keep their arrow and amount in `--text-dim`. Full comparisons, sample counts, availability
explanations and source diagnostics remain in Coach details. Shortening the caption never replaces the model’s full
context. Padding and tile gaps use `--space-3`, slot gaps use `--space-0-5`, corners use `--r-md`, and the label,
figure and context take the card type roles.
The Service Level Expectation qualifier is inline at `--fs-xs`; unavailable prose uses `--fs-md`.
Group labels appear only in Customise, which adds one 24px edit row plus a slot gap to every number card and keeps
its own fixed 170px height whether or not a card carries a chip.
The grip stays in the label; edit actions have their own row; the SLE picker occupies the footer. Info targets
remain 24px. Restored distribution tiles keep their original order, markers and controls, at two card slots wide (412px) with
natural height. At 560px and below every card, distributions included, is one full strip width, one per page. These fixed dimensions are content
geometry, outside the spacing scale. Native keyboard, touch and wheel scrolling use the global scrollbar style.

**KPI image source notes.** `planKpiCard(groups, scopeText, sourceNotes = [])` appends optional source notes
below the groups as existing context draw commands. Reserve one existing context-row pitch per line and the card's
bottom padding. Notes use the existing export context font and theme-resolved ink, fit the card width in full, and
do not truncate the source reason or next action.

**Current headline details in Coach.** Short info stays one plain paragraph of at most 400 characters.
View full details in Coach opens a neutral, permanently open section outside the Findings/Guides pane.
Its header reuses `.coach-title`; the body labels What it means, Current selection and Supporting detail reuse
`.coach-block-label`, with complete plain text in `.coach-means` paragraphs. Omit absent fields. This is current
data-specific detail, separate from static teaching and detector findings. Back to headline occupies the existing
`.coach-guide-foot` divided footer. The section uses `--space-5` padding, `--space-4` bottom margin and grid gaps,
`--surface`, a 1px `--border` edge and `--r-lg`. Its header title has zero margin. Body measure is
`--prose-max-w`, children have `min-width:0`, block-label margins are `0 0 var(--space-1)`, and paragraphs retain
Coach font, relaxed line height and zero margin. The definition uses `--text`. Full text uses `white-space:pre-wrap`
and `overflow-wrap:anywhere`, with native page scrolling. Hidden sections take no space. Both the section and strip
clear measured sticky chrome with `scroll-margin-top:calc(var(--chrome-h, 0px) + var(--space-4))`.
No accordion, severity stripe, badge or finding-count contribution belongs to this pattern.

## 4. Surface conventions

- **Collapse animation.** A show/hide surface animates `grid-template-rows: 0fr -> 1fr`, never
  `display` (`display` isn't animatable, so a `display:none` -> `flex` toggle can only pop). Precedent
  `.coach-body`, now also `.customise-bar`. Three levels are required and the split is load-bearing: an `fr`
  row floors at its item's **min-content** size and `min-height:0` only zeroes the CONTENT box, so
  padding/border on the clip element itself pins the collapsed row open (17px, for the customise bar) AND
  stops the interpolation running at all. The clip carries `overflow:hidden; min-height:0` and NOTHING else;
  padding/background/border go on an inner element inside it. Pair it with `visibility` (delayed out,
  immediate in) so the collapsed surface is genuinely inert — not clickable, not focusable. The Type and Label
  disclosure variant above instead keeps visibility constant and uses the clipped grid, inert and `aria-hidden`
  together; inherited visibility transitions would postpone its synchronous opening focus under reduced motion.
  `prefers-reduced-motion` needs no per-surface rule; the global `*` transition reset handles it.
- **Form control boundary.** A text-like input or select rests on a 1px `--control-border` edge, never `--border`,
  which clears the 3:1 that WCAG 1.4.11 asks of a control's boundary; `--border` stays the hairline of cards, chips,
  panels and segmented tracks. On focus it keeps its accent border where its rule sets one and the global
  `--focus-ring` shows, so no form control suppresses that ring on keyboard focus, because the accent border alone is
  too close to the resting edge to signal focus. `tests/accessibility.spec.ts` pins both. Named exceptions: an open
  rename's accent edge (`.snapshot-name-input`) and the active states `.whatif-active` and `.group-active`.
- **Quality on Now.** Keep the heading, selected dates, delivered count and **Data coverage** ghost button in a
  wrapping row. Below it, place the chart on the left and a two-by-two tile grid on the right (`1.14fr 1fr`).
  Stack the chart above the tiles at 1100px and use one tile per row at 560px. Both grids use `--space-3` gaps.
  Give each chart and tile a `--surface` background, 1px `--border`, `--r-sm` corners and `--space-4` padding.
  Tiles use a neutral 2px `--text-faint` top stripe, the shared tabular figure and a dim caption.
- **Quality tiles.** In reading order, **Open bugs now** pairs its count with a workflow category strip where
  available, **Bugs closed** with up to 12 recent weekly bars, then **Bug rate** and **Returned** with rings for
  [coverage](METRICS.md#bug-rate-and-returned-coverage) when measurable. Use the Engineering bars and rings at
  `--fs-3xl` height. Keep each native `.kpi-tile-action` and its info button or
  **Partial** interactive chip as separately focusable siblings. Give the tile action a visible ring around the whole tile.
- **Quality chart and detail.** The pressed segment selects **Weekly** flow bars or the **Backlog** line with
  `--accent-4` points and no series legend. Keep chart info and **List weeks** in the title row. Both series,
  the line and the week list open the same week in the shared detail panel. Show the status chart and **List
  statuses** only inside **Open bugs now** when there are statuses to plot. Replacing or closing the panel
  returns its chart to the hidden holder. Print the selected flow chart and tiles without the panel or status chart.
- **Engineering flow strip.** Group native tile actions on one `--surface` with 1px `--border` dividers and
  `--r-lg` outer corners. Use a compact label, tabular value, dim caption and an inset `--focus-ring`.
  Keep three or four equal columns above 1100px, two at 1100px (an odd last action spans both) and one at 560px.
  Production delivery uses a separate heading and four individually bordered actions at the same breakpoints.
  Coverage and inactive explanations use ghost buttons. Each action opens its evidence in the detail panel.
- **Engineering microvisuals.** Fit labelled bars in an 88 × 30px area that can shrink to 42px wide.
  Scale heights to the largest observation and keep zero at zero. Use `--accent-4`, with a faded, diagonally
  striped fill for partial weeks. A 32px ring repeats the clean percentage against `--border` and stays hidden
  from assistive technology. Keep unavailable figures and unmeasured tiles free of illustrative graphics.
- **Themed `<select>`.** A themed single-choice select carries token-styled surface/border/radius/font, a
  `:focus` accent border, and `appearance:none` with the per-theme `--select-caret` chevron from the shared
  rule in `src/style/03a-controls.css`; a new themed select joins that rule, as the Engineering flow and Production delivery
  headings' `.engineering-repository-select` does with the sprint-length picker's chrome, and a long
  repository name shrinks that select to the header's room and is cut with an ellipsis. The token bakes each theme's
  `--text-dim` hex into its SVG, because a `data:` URI image cannot read `currentColor` or `var()`, so a
  `--text-dim` change updates the caret in the same edit. Each group sets its own `background-position` inset
  and a `padding-right` that clears the chevron, and uses `background-color`, never the `background`
  shorthand, which resets the image. Listbox selects (`size` > 1 or `multiple`) keep their native rendering.
  `tests/select-caret-theme.spec.ts` pins the caret. The state pairing is `:hover, :focus` (NOT `:focus-visible`) — matching the sibling selects and
  deterministic under programmatic focus (a `:focus-visible` assertion was flaky).
- **Interactive affordance.** Affordance is CSS state on the control (lift + accent ring +
  count chip), never instruction copy in a subtitle, and every such affordance is gated on `:not(:disabled)`
  so a zero-count row can't read as clickable.
- **Scrollbars are global, never per-surface, and sit beside the content.** The shell themes every
  scrolling surface once from the root in `src/style/03-colour-blind-and-base.css`: `color-scheme` on
  `html` (flipped by `[data-theme="light"]`) and a `::-webkit-scrollbar` block (a `--space-5` bar, thumb
  `--control-border` drawn `--space-1-5` wide inside a transparent border and at least `--space-5` long, hover `--text`, transparent track and corner) from which Chromium and WebKit draw every
  scroller's bar. The thumb rests on `--control-border` so it clears the 3:1 that WCAG 1.4.11 asks of a component
  against every surface a scroller sits on, and hovers to `--text`, because `--text-dim` sits too close to the
  resting thumb in the dark theme to show. In Chromium the whole bar is the pointer target, so a press anywhere across its 24px pages the scroller or drags the thumb, and the bar meets WCAG 2.2 Success Criterion 2.5.8, Target Size (Minimum), by its size. A narrower bar meets no exception: sizing it ends the user agent control exception, a control touches the page's bar at phone width so Spacing fails, and keyboard, wheel and touch scrolling are no control on the page for Equivalent. A bar drawn that way always takes layout room, so a scrolling surface's content ends
  where its bar begins on every platform, overlay-scrollbar platforms such as macOS and the Linux desktop
  webview included. The standard `scrollbar-width: thin` and `scrollbar-color: var(--control-border) transparent`
  pair sits behind `@supports not selector(::-webkit-scrollbar)`, so only an engine without those
  pseudo-elements, Firefox, reads it: in Chromium and WebKit either standard property switches the
  `::-webkit-` rules off and brings back the platform's overlay bar, which is drawn over the content and
  for which `scrollbar-gutter` reserves no room. Firefox keeps its platform's overlay bar where the
  platform uses one. `tests/themed-scrollbar.spec.ts` pins the bar's room, its 24px pointer target, the thumb's drawn width and minimum length, the thumb's resting and hover colours, its 3:1 contrast with the surface behind it, and the corner in Chromium
  with overlay scrollbars on. A new scrolling surface inherits all of it, so give it its `overflow` and
  `max-height` and nothing else: no per-surface scrollbar rule, no `scrollbar-gutter` and no padding to
  clear the bar.

## 5. Copy tiers

- User-facing explanatory copy follows one compact path: a plain sentence saying what the thing is and why it
  matters, then how to read it, then what to do. Keep a hard length cap and write for a first-time visitor. Name
  each metric's terminology alias once as "Kanban-method terminology"; never present licensed Kanban University
  marks or courseware as product copy.
- Explanatory copy has three fixed tiers: a subtitle is a one-line definition or concise data-aware headline
  caption, a tooltip is at most one short paragraph, and long-form teaching lives on the Coach tab. Diagnostic
  surfaces (the Lead, Cycle, Aging, and Throughput takeaway lines and chart labels) state descriptive facts only, never advice; commitment wording
  ("what you quote", "safe bet") belongs to the Monte Carlo forecast card alone.

## 6. Breakpoints

The documented widths, each written as an inclusive `max-width` query:

| Width | What turns |
|---|---|
| 560px | The Filters drawer goes full width, still starting below the sticky chrome as it does at every width (reading the measured `--chrome-h`, never a pixel constant); the view opening spans the full width and every headline card is one full strip width; the view tabs hide their icons so every label shows whole; the hosted demo's header link shortens to Download Desktop |
| 640px | The per-group scatter small multiples (`.sm-grid`) go one column |
| 700px | Header reflow, 16px gutters (`var(--space-4)`, pinned by `tests/responsive-narrow.spec.ts`), and [narrow-screen chart layout](ARCHITECTURE.md#charts-and-interaction); the view opening stacks, with Previous and Next right-aligned under the question; the Usage Token flow buttons go one column; the Aging chart's gutter holds ranks only and its band key shows; the Connect a source card stacks its source rail above the pane |
| 860px | The Coach guides library becomes the grouped accordion; the CSS rule and `coachNarrowGuidesMedia` in `src/script/07b-coach.js` stay the same width |
| 1000px | The per-group scatter small multiples (`.sm-grid`) cap at two columns |
| 1100px | The wide layout turns narrow: the card grid (`.grid`) goes single-column, and each cluster and tile set switches to the layout its own rule sets at this width; the Usage top figures go two-up and the pull request plots stack; headline figures retain native horizontal overflow |
| 1180px | Labelled actions in the header and the view-mode strip hide their `.sb-label` text and go icon-only, except Tools; grouped Tools actions retain full captions |
| 1400px | The Monte Carlo grid (`.montecarlo-grid`) and the scatter-plus-histogram grid inside the Lead Time and Cycle Time cards (`.lt-grid`) go single-column |

These eight are the whole ladder. A `min-width` query is only ever the complement of a ladder width (width plus
1px), the wide side of the same turn: currently 1101px (the wide-only rules and half-width Lead and Cycle card
internals) and 1181px (the count-badge line-height that applies only while
header labels show). A new layout reuses a listed width. `scripts/lib/design-tokens.test.mjs` ("every layout width query
sits on the breakpoint ladder") pins the ladder and goes red on any other width in the stylesheet or scripts.

- The 1100px grid collapse is written `@media (max-width: 1100px)`, so it is INCLUSIVE — the turn happens *at*
  1100px, and a criterion phrased ">=1100px pairs" is the wording that is wrong, not the CSS. The breakpoint is
  repeated across several sites in `src/style/` and
  predates any one issue: moving one site desyncs the others and shifts every grid app-wide. Pin the real
  behaviour with an exact-1100 assertion instead. Headline figures do not collapse at this width.
- Phone header rules live inside the existing `@media (max-width: 700px)` block. The wordmark is 26px at every
  width, so there is no phone override to leak, and the icon-only action rule starts at 1180px rather than 700px
  because the row also carries the view tabs.
- Closed phone chrome keeps the maintained budgets in `tests/responsive-narrow.spec.ts`: phone header at most
  165px, desktop header at most 90px, phone strip at most 100px and combined sticky chrome at most 33% of the
  viewport. Revealing existing gated actions adds no extra strip row. Tools and direct controls remain reachable down to 320px. Final production
  screenshots and measured closed-chrome comparison belong to the pull request evidence, identified by dataset,
  viewport and theme; fixture-specific measurements are not universal pixel thresholds.
- The Connect a source card (`.connect-source` in `src/style/04a-connect.css`) is desktop-only. Above 700px its grid
  keeps a fixed 180px source rail, and the pane holding the source controls gets the rest. At 700px and below the
  rail stacks above the pane and both take the card's full width. Beside the pane, the rail's title and tabs
  (`.connect-source-rail-content`) stick, so the capped row scrolls the pane under them; in a short window, where the
  page scrolls, they stick below `--chrome-h`. The card and the drop zone use `overflow: clip`, which unlike `hidden`
  makes no scroll box for the rail to stick to. Each pane state fills exactly one action, through
  `watchConnectSourceNextStep` in `src/script/01-live-connect.js`. Every other action is a ghost, and Copy
  diagnostics is `.linklike` at `--fs-sm`. Its supported minimum is the desktop window's `minWidth` of 900px in
  `src-tauri/tauri.conf.json`. At that width the GitHub repository chooser, its list and its Load action stay inside
  the card at 426px wide, measured in Chromium, under 200% display scaling and with every `--fs-*` token doubled:
  display scaling keeps the layout at 900 CSS pixels, and the fixed-pixel type ignores a browser's default font size.
  The webview has no page zoom, because `zoomHotkeysEnabled` keeps Tauri's default, off. Below that minimum, the
  stacked layout keeps the saved copy notice and its actions readable and reachable at 390px. Lowering the window
  minimum or turning page zoom on first needs the other pane states measured at the new width. Unverified: the
  doubled tokens simulate text resizing rather than a system setting, and no measurement covers a built desktop app,
  the macOS and Linux WebKit webviews, the Windows text-size setting in WebView2, or a screen reader.

## 7. Prototyping

Build a repository prototype from the shipped tokens and components by default. If you use an external design
tool, base its working copy on the shipped design system. Use external handoff bundles as input to the approved
design. Carry approved changes back to the repository's token blocks or component patterns.
