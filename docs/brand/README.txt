FLOWGAUGE — BRAND ASSETS (dial-o)
=================================

Files
-----
favicon-dark-16/32/48.png     Browser-tab favicons, WHITE needle (transparent) — for dark tabs
favicon-light-16/32/48.png    Browser-tab favicons, INK needle (transparent) — for light tabs
icon-180.png                  Apple touch / home-screen icon (dark tile)
icon-512.png                  PWA / store icon (dark tile)
icon-light-180.png / icon-light-512.png   Light-tile variants (dark surfaces / iOS light slot)
docs/brand/desktop-icon-source-512.png   Desktop icon regeneration source for src-tauri/icons/
mark-dark.png                 Standalone dial mark, WHITE needle (transparent) — place on dark
mark-light.png                Standalone dial mark, INK needle (transparent) — place on light
logo-on-dark.png / logo-on-light.png      Full "Flowgauge" dial-o wordmark lockups (transparent)

The needle
----------
The dial needle is always maximum contrast with whatever sits behind it:
white #e6edf3 on dark, ink #0e1116 on light. The ring stays brand blue #6c91c2.
That's why every mark ships as a dark/light pair — pick the one whose needle
contrasts the surface. The 16px favicons use a slightly bolder needle so it
still reads at tab size.

Favicon — paste into <head>
---------------------------
The browser tab follows the OS/browser theme, so serve the matching needle:

<link rel="icon" type="image/png" sizes="32x32" media="(prefers-color-scheme: dark)"  href="favicon-dark-32.png">
<link rel="icon" type="image/png" sizes="16x16" media="(prefers-color-scheme: dark)"  href="favicon-dark-16.png">
<link rel="icon" type="image/png" sizes="32x32" media="(prefers-color-scheme: light)" href="favicon-light-32.png">
<link rel="icon" type="image/png" sizes="16x16" media="(prefers-color-scheme: light)" href="favicon-light-16.png">
<link rel="apple-touch-icon" sizes="180x180" href="icon-180.png">

(Place the PNGs next to your index.html, or adjust the href paths. Want just one
favicon? Use the dark / white-needle pair — most browser tabs skew dark.)

PWA manifest (optional)
-----------------------
"icons": [
  { "src": "icon-512.png", "sizes": "512x512", "type": "image/png" }
]

Palette
-------
Background #0e1116   Accent (blue) #6c91c2   Text #e6edf3   Light tile #f0ece4
Display font: Fraunces 800   ·   UI: Inter Tight   ·   Mono: JetBrains Mono
