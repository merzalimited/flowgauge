/** @param {Element|null} [trigger] @returns {Element|null|undefined} */
function headerActionTrigger(trigger) {
  return trigger?.closest('#toolsPanel') ? document.getElementById('toolsBtn') : trigger;
}

// Anchor a header popover under its trigger button: right-align the panel's right edge
// under the button's right, clamp left to a 16px gutter, drop it just below; width caps at
// viewport−32. One copy shared by the notif / appearance / snapshot panels. (Distinct from
// anchorToLiveChip, which adds a right-edge clamp these header popovers deliberately omit.)
/** @param {HTMLElement} panel @param {HTMLElement} btn @param {number} maxWidth */
function anchorPopoverToButton(panel, btn, maxWidth) {
  const rect = /** @type {HTMLElement} */ (headerActionTrigger(btn)).getBoundingClientRect();
  const width = Math.min(maxWidth, window.innerWidth - 32);
  let left = rect.right - width;
  if (left < 16) left = 16;
  panel.style.left = `${left}px`;
  panel.style.top = `${rect.bottom + 6}px`;
}

// Closed ⇒ inert: keep a hidden header popover's controls out of the tab order AND the
// a11y tree (axe aria-hidden-focus — aria-hidden alone leaves them keyboard-reachable,
// since these panels are only visually hidden via opacity/pointer-events). Open ⇒
// focusable again. Shared by the snapshot / notif / appearance header popovers
// AND #tweaksPanel's setTweaksOpen.
/** @param {HTMLElement} panel @param {boolean} open @param {Element|null} [trigger] */
function setPopoverInert(panel, open, trigger) {
  panel.setAttribute('aria-hidden', String(!open));
  // Closing inerts the panel; if focus is still INSIDE it, hand focus back to the
  // trigger BEFORE inerting so it doesn't fall to <body>. The contains() guard makes
  // this a no-op for closes where focus already moved away (outside-click), and covers
  // EVERY close path — Escape, load-btn/row clicks — not just the keyboard one.
  if (!open && trigger && panel.contains(document.activeElement)) /** @type {HTMLElement} */ (headerActionTrigger(trigger)).focus();
  panel.inert = !open;
}

// The header popovers are mutually exclusive (same z-tier). This is the ONE
// list of their closers: every openX() calls closeHeaderPopovers() before
// opening itself (closing self first is a harmless no-op), so adding a popover
// means adding its closer HERE + one call in its open — not an edit in
// every sibling's open function.
function closeHeaderPopovers() {
  [closeBreakdownMenu, closeToolsPanel, closeSnapshotPanel, closeNotifPanel, closeAppearancePanel, closeExportPanel, closeLiveBoardMenu, closeGithubChipMenu, closeBoardSwitcher]
    .forEach(close => close());
}

function openToolsPanel() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('toolsPanel'));
  const btn = /** @type {HTMLElement} */ (document.getElementById('toolsBtn'));
  closeHeaderPopovers();
  anchorPopoverToButton(panel, btn, 280);
  panel.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  setPopoverInert(panel, true);
  Array.from(panel.querySelectorAll('button')).find(action => action.getClientRects().length)?.focus();
}

function closeToolsPanel() {
  const panel = /** @type {HTMLElement} */ (document.getElementById('toolsPanel'));
  panel.classList.remove('open');
  /** @type {HTMLElement} */ (document.getElementById('toolsBtn')).setAttribute('aria-expanded', 'false');
  setPopoverInert(panel, false, document.getElementById('toolsBtn'));
}

function initToolsPanel() {
  const btn = /** @type {HTMLElement} */ (document.getElementById('toolsBtn'));
  const panel = /** @type {HTMLElement} */ (document.getElementById('toolsPanel'));
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeToolsPanel();
    else openToolsPanel();
  });
  document.addEventListener('click', e => {
    if (panel.classList.contains('open') && !panel.contains(/** @type {Node|null} */ (e.target)) && !btn.contains(/** @type {Node|null} */ (e.target))) closeToolsPanel();
  });
  document.addEventListener('focusin', e => {
    if (panel.classList.contains('open') && !panel.contains(/** @type {Node|null} */ (e.target)) && !btn.contains(/** @type {Node|null} */ (e.target))) closeToolsPanel();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeToolsPanel();
  });
  window.addEventListener('resize', closeToolsPanel, { passive: true });
}

function openNotifPanel() {
  const panel = document.getElementById('notifPanel');
  const btn = document.getElementById('notifBell');
  if (!panel || !btn) return;
  closeHeaderPopovers();     // mutually exclusive header popovers — see closeHeaderPopovers
  anchorPopoverToButton(panel, btn, 420);
  panel.classList.add('open');
  setPopoverInert(panel, true);
  btn.setAttribute('aria-expanded', 'true');
  renderNotifList();
}

function closeNotifPanel() {
  const panel = document.getElementById('notifPanel');
  panel?.classList.remove('open');
  if (panel) setPopoverInert(panel, false, document.getElementById('notifBell'));
  document.getElementById('notifBell')?.setAttribute('aria-expanded', 'false');
}

// Mirror initSnapshotSystem: toggle on bell click, close on outside-click / Esc,
// delegate the "Show" restores. Panel stops propagation so inner clicks
// don't auto-close.
function initNotificationsTray() {
  const btn = document.getElementById('notifBell');
  const panel = document.getElementById('notifPanel');
  if (!btn || !panel) return;
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeNotifPanel();
    else openNotifPanel();
  });
  panel.addEventListener('click', e => {
    e.stopPropagation();
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    const r = /** @type {HTMLElement|null} */ (e.target.closest('.notif-restore'));
    if (r) revealAdvisories([/** @type {AdvisoryId} */ (r.dataset.notifId)]);
  });
  // Limitation chips are rebuilt with the figures they mark, so one delegated listener serves them all.
  document.addEventListener('click', e => {
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    const chip = /** @type {HTMLElement|null} */ (e.target.closest('.limit-chip'));
    if (chip) revealAdvisories(/** @type {AdvisoryId[]} */ (/** @type {string} */ (chip.dataset.limitIds).split(' ')), chip.dataset.limitSurface);
  });
  document.addEventListener('click', e => {
    if (!panel.classList.contains('open')) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    if (e.target.closest('#notifPanel') || e.target.closest('#notifBell')) return;
    closeNotifPanel();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeNotifPanel();   // setPopoverInert restores focus to the bell
  });
}

// ── APPEARANCE PANEL — header popover (theme + CVD palette) ──────────────────
// Top-level chrome like the snapshot/notif panels: the trigger lives in the
// always-visible header (NOT the data-gated viewmode strip or Filters drawer),
// so appearance is reachable from the empty-state storefront. Wired ONCE at
// init — nothing here is rebuilt by renderDashboard, so there's no sync in
// syncControlsFromState and no listeners in attachControlListeners.
function syncAppearanceControls() {
  const look = state.omarchyLook;
  const activeVal = look.available && look.follow ? 'omarchy' : state.theme;
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#themeToggle button')).forEach(b => {
    const on = b.dataset.themeVal === activeVal;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const note = /** @type {HTMLElement} */ (document.getElementById('omarchyLookNote'));
  note.hidden = !look.available;
  if (!look.follow) note.textContent = OMARCHY_LOOK_NOTES.standard;
  else note.textContent = look.palette ? OMARCHY_LOOK_NOTES.following : OMARCHY_LOOK_NOTES.unusable;
  const cvdToggle = /** @type {HTMLInputElement|null} */ (document.getElementById('cvdPaletteToggle'));
  if (cvdToggle) cvdToggle.checked = /** @type {boolean} */ (state.cvdPalette);
}

function openAppearancePanel() {
  const panel = document.getElementById('appearancePanel');
  const btn = document.getElementById('appearanceBtn');
  if (!panel || !btn) return;
  closeHeaderPopovers();   // mutually exclusive header popovers — see closeHeaderPopovers
  anchorPopoverToButton(panel, btn, 330);
  panel.classList.add('open');
  setPopoverInert(panel, true);
  btn.setAttribute('aria-expanded', 'true');
  syncAppearanceControls();
  Array.from(/** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('button, input'))).find(control => control.getClientRects().length)?.focus();
}

function closeAppearancePanel() {
  const panel = document.getElementById('appearancePanel');
  panel?.classList.remove('open');
  if (panel) {
    setPopoverInert(panel, false, document.getElementById('appearanceBtn'));
    tooltipSystem.unpinWithin(panel);   // a closing panel takes its pinned tip with it
  }
  document.getElementById('appearanceBtn')?.setAttribute('aria-expanded', 'false');
}

function initAppearancePanel() {
  const btn = document.getElementById('appearanceBtn');
  const panel = document.getElementById('appearancePanel');
  if (!btn || !panel) return;
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeAppearancePanel();
    else openAppearancePanel();
  });
  // Click-away by EXCLUSION, not a blanket stopPropagation on the panel: the
  // tooltip system's click-to-pin is a document-level delegate, so swallowing
  // bubbles inside the panel would break pinning the CVD info tooltip. The
  // pinned popover itself is excluded too, so interacting with it (or its ×)
  // doesn't dismiss the panel underneath. Focus leaving by keyboard closes it through
  // the same exclusion (pinning that tooltip moves focus into the popover) and keeps its new focus.
  /** @param {Event} e */
  const closeOnOutside = e => {
    if (!panel.classList.contains('open')) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    if (e.target.closest('#appearancePanel') || e.target.closest('#appearanceBtn')
      || e.target.closest('.tooltip-popover')) return;
    closeAppearancePanel();
  };
  document.addEventListener('click', closeOnOutside);
  document.addEventListener('focusin', closeOnOutside);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeAppearancePanel();   // setPopoverInert restores focus to the trigger
  });
  // Theme toggle — no-op if already on the selected option.
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#themeToggle button')).forEach(themeBtn => {
    themeBtn.addEventListener('click', () => {
      const val = themeBtn.dataset.themeVal;
      const look = state.omarchyLook;
      if (val === 'omarchy') {
        if (look.follow) return;
        look.follow = true;
        try { localStorage.removeItem('flowDash.omarchyLook'); } catch (_) {}
        syncAppearanceControls();
        pollOmarchyTheme();
        return;
      }
      if (state.theme === val && !(look.available && look.follow)) return;
      const shownMode = effectiveTheme();
      state.theme = /** @type {string} */ (val);
      try { localStorage.setItem('flowDash.theme', state.theme); } catch (_) {}
      if (look.available) {
        look.follow = false;
        look.palette = null;
        look.missedRead = false;
        try { localStorage.setItem('flowDash.omarchyLook', 'standard'); } catch (_) {}
      }
      syncAppearanceControls();
      applyAppearance();
      repaintForMode(shownMode);
    });
  });
  // System follows the device live; an Omarchy palette in force keeps deciding the mode.
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', e => {
    if (state.theme !== 'system' || state.omarchyLook.palette) return;
    applyAppearance();
    repaintForMode(e.matches ? 'dark' : 'light');   // the mode shown before the device changed
  });
  // Colour-blind-safe palette (breakdown categorical + percentile and state colours).
  document.getElementById('cvdPaletteToggle')?.addEventListener('change', e => {
    state.cvdPalette = /** @type {HTMLInputElement} */ (e.target).checked;
    try { localStorage.setItem('flowDash.cvdPalette', state.cvdPalette ? '1' : '0'); } catch (_) {}
    applyAppearance();   // set/clear [data-cvd] so the CSS-var swap reaches DOM chips/marks/chrome
    if (state.rows.length) refresh();   // repaint canvases — they read state.cvdPalette at render time
    repaintUsageView();
  });
  // First paint reflects the persisted preference (initAppearance has already
  // loaded localStorage into state by the time this runs).
  syncAppearanceControls();
}

// ── APPEARANCE — theme + CVD breakdown palette ────────────────────────────────
// Applies the effective theme, the Omarchy palette + state.cvdPalette to the DOM and Chart.js defaults.
// Called at startup (from the INIT block below) and from the drawer listeners
// on user preference changes. Charts are rebuilt by a refresh() after this;
// calling it standalone at startup is safe because no charts exist yet.
// Flowgauge brand — LIGHT-theme variants of the theme-swapped assets. The DARK
// defaults ship inline in the HTML (the <head> apple-touch link + the header
// wordmark <img>); these light data URIs are the complements applyAppearance()
// swaps in when the effective theme is light. Inlined to keep the single-file contract.
// The dark URIs are captured lazily from the DOM on first apply (below) so they
// aren't duplicated here as string literals.
// The wordmarks are the designer's TRULY TRANSPARENT exports (dial-logo-on-*-
// transparent.png) — light-ink for the dark header, dark-ink for the light one —
// so they sit cleanly on the translucent, blurred header bar in either theme.
const FG_WORDMARK_LIGHT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAA28AAADwCAYAAACXF1z3AAAQAElEQVR4Aey9C5wcxX3v+6+eXaEgFkQQO9KspF0jOXLg2AHjY4uYh7iQBAgk8uHhxDxO4gCOJdnSNXlwIPda3Bs4Jo4dZEtyeMRJzCM2iAMJ2CIOfBAiMSInshQ7lq2PJXtX2h1pFjnIWsCLNN11/v+e2dU+5tHdVd3TM/PbT9f2o6r+9a9vdfXUv6q62iH8gQAIgAAIgAAIgAAIgAAIgAAIpJ4AjLfUF1HaFYR+IAACIAACIAACIAACIAACSRCA8ZYEZaQBAiBQnQB8QAAEQAAEQAAEQAAEAhGA8RYIEwKBAAiAAAiklQD0AgEQAAEQAIF2IQDjrV1KGvkEARAAARAAARCoRADXQAAEQKBpCMB4a5qigqIgAAIgAAIgAAIgAALpIwCNQCA5AjDekmONlEAABEAABEAABEAABEAABEBgMoEQZzDeQsBCUBAAARAAARAAARAAARAAARBoFAEYb40in+50oR0IgAAIgAAIgAAIgAAIgEDKCMB4S1mBQB0QaA0CyAUIgAAIgAAIgAAIgIBtAjDebBOFPBAAARAAAXMCkAACIAACIAACIDCNAIy3aUhwAQRAAARAAARAoNkJQH8QAAEQaEUCMN5asVSRJxAAARAAARAAARAAARMCiAsCqSQA4y2VxQKlQAAEQAAEQAAEQAAEQAAEmpdAPJrDeIuHK6SCAAiAAAiAAAiAAAiAAAiAgFUCMN6s4ky3MGgHAiAAAiAAAiAAAiAAAiDQvARgvDVv2UFzEEiaANIDARAAARAAARAAARBoIAEYbw2Ej6RBAARAoL0IILcgAAIgAAIgAAImBGC8mdBDXBAAARAAARAAgeQIICUQAAEQaHMCMN7a/AZA9kEABEAABEAABECgXQggnyDQ7ARgvDV7CUJ/EAABEAABEAABEAABEACBJAg0PA0Ybw0vAigAAiAAAiAAAiAAAiAAAiAAAvUJwHirzyjdIaAdCIAACIAACIAACIAACIBAWxCA8dYWxYxMgkB1AvABARAAARAAARAAARBoDgIw3pqjnKAlCIAACKSVAPQCARAAARAAARBIiACMt4RAIxkQAAEQAAEQAIFKBHANBEAABEAgKAEYb0FJIRwIgAAIgAAIgAAIgED6CEAjEGgjAjDe2qiwkVUQAAEQAAEQAAEQAAEQAIHJBJrpDMZbM5UWdAUBEAABEAABEAABEAABEGhbAjDeUln0UAoEQAAEQAAEQAAEQAAEQAAEJhOA8TaZB85AoDUIIBcgAAIgAAIgAAIgAAItRwDGW8sVKTIEAiAAAuYEIAEEQAAEQAAEQCB9BGC8pa9MoBEIgAAIgAAINDsB6A8CIAACIBADARhvMUCFSBAAARAAARAAARAAARMCiAsCIFCJAIy3SlRwDQRAAARAAARAAARAAARAoHkJtKjmMN5atGCRLRAAARAAARAAARAAARAAgdYiAOMtufJESiAAAiAAAiAAAiAAAiAAAiAQmQCMt8joEBEEkiaA9EAABEAABEAABEAABNqZAIy3di595B0EQKC9CCC3IAACIAACIAACTU0AxltTFx+UBwEQAAEQAIHkCCAlEAABEACBxhKA8dZY/kgdBEAABEAABEAABNqFAPIJAiBgSADGmyFARAcBEAABEAABEAABEAABEEiCANKA8YZ7AARAAARAAARAAARAAARAAASagACMN8NCQnQQAAEQAAEQAAEQAAEQAAEQSIIAjLckKCMNEKhOAD4gAAIgAAIgAAIgAAIgEIgAjLdAmBAIBEAABNJKAHqBAAiAAAiAAAi0CwEYb+1S0sgnCIAACIAACFQigGsgAAIgAAJNQwDGW9MUFRQFARAAARAAARAAgfQRgEYgAALJEYDxlhxrpAQCIAACIAACIAACIAACIDCZAM5CEIDxFgIWgoIACIAACIAACIAACIAACIBAowjAeKtEHtdAAARAAARAAARAAARAAARAIGUEYLylrECgTmsQQC5AAARAAARAAARAAARAwDYBGG+2iUIeCIAACJgTgAQQAAEQAAEQAAEQmEYAxts0JLgAAiAAAiAAAs1OAPqDAAiAAAi0IgEYb61YqsgTCIAACIAACIAACJgQQFwQAIFUEoDxlspiaVulMqeeccYpcxYsyOVyfe+aN6/3vXPn912U7Vl4Zfe83quz2eystiWDjIMACIAACIAACIBAExGAqvEQgPEWD9e2kbpkyZKunp6e03K5RQuy8+e/Ozu/7wNsbF0ixha76+fmeldk5/Xe0Z1b+OlsT999c3t6v5LN9T3O1zdnc72vZHt69/C+wE6zK84YdQ9nXGfIJf19T9F27ektpNUzStEmlZm5qW3AIqMgAAIgAAIgAAIgAAIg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';
const FG_TOUCH_LIGHT = 'data:image/png;base64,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';
/** @type {{wordmark: string|null, touch: string|null}} */
const fgDarkSources = { wordmark: null, touch: null };

// ── OMARCHY THEME — the desktop's live colours, worked out by 06e-omarchy-palette.js ──
// Everything else a theme must not change (chart, percentile and status colours) is left off this list.
const OMARCHY_THEME_TOKENS = [
  '--bg', '--bg-rgb', '--surface', '--surface-2', '--border', '--text', '--text-dim', '--text-faint',
  '--accent', '--accent-rgb', '--accent-hover', '--accent-pressed', '--accent-text', '--on-accent',
];
const OMARCHY_CALENDAR_INK_TOKEN = '--omarchy-cal-ink';
const OMARCHY_THEME_POLL_MS = 2000;
const OMARCHY_LOOK_NOTES = {
  following: "Following your Omarchy theme. Dark and Light switch to Flowgauge's standard look.",
  unusable: "Your Omarchy theme's colour file is missing or can't be used, so Flowgauge's standard look is showing. Choose another Omarchy theme to try again.",
  standard: "Showing Flowgauge's standard look. Omarchy follows your system theme.",
};

// Canvas ink is standard per mode and everything else follows CSS, so only a change of mode redraws.
/** @param {string} previousMode */
function repaintForMode(previousMode) {
  if (effectiveTheme() === previousMode) return;
  if (state.rows.length) refresh();   // pre-data there's nothing to re-render
  repaintUsageView();   // the Usage view sits outside refresh()
}

// A theme change replaces Omarchy's theme folder, so one non-theme read is expected mid-swap: only a
// second in a row gives the standard look. A failed call counts as a non-theme read.
async function pollOmarchyTheme() {
  const look = state.omarchyLook;
  if (!look.follow) return;
  const read = ++look.reads;
  const answer = await /** @type {(command: string) => Promise<unknown>} */ (/** @type {unknown} */ (tauriInvoke()))('omarchy_theme_read').catch(() => null);
  if (!look.follow || read !== look.reads) return;   // the choice changed, or a newer read was issued, while the read was out
  const palette = omarchyPalette(answer);
  if (!palette && look.palette && !look.missedRead) {
    look.missedRead = true;
    return;
  }
  look.missedRead = false;
  if (JSON.stringify(palette) === JSON.stringify(look.palette)) return;
  const shownMode = effectiveTheme();
  look.palette = palette;
  syncAppearanceControls();
  applyAppearance();
  repaintForMode(shownMode);
}
function applyAppearance() {
  const isLight = effectiveTheme() === 'light';
  const palette = state.omarchyLook.palette;
  const rootStyle = document.documentElement.style;
  for (const token of OMARCHY_THEME_TOKENS) {
    if (palette) rootStyle.setProperty(token, palette.tokens[token]);
    else rootStyle.removeProperty(token);
  }
  if (palette) document.documentElement.setAttribute('data-omarchy', 'on');
  else document.documentElement.removeAttribute('data-omarchy');
  // Set or clear the [data-theme] attribute on <html>. `:root` holds the dark
  // defaults; `[data-theme="light"]` in the <style> block overrides them.
  if (isLight) {
    document.documentElement.setAttribute('data-theme', 'light');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
  // The opt-in colour-blind-safe palette is a SECOND, orthogonal axis: setting
  // [data-cvd="on"] swaps the percentile and state CSS vars for the DOM surfaces
  // (chips, dist-marks, MC result rows, SLE qualifier, state chrome) and,
  // through refreshChartTheme() below, the canvas colours.
  // Mirrors the data-theme pattern so the [data-cvd="on"] override blocks apply —
  // applyAppearance honours its own header-comment contract.
  if (state.cvdPalette) {
    document.documentElement.setAttribute('data-cvd', 'on');
  } else {
    document.documentElement.removeAttribute('data-cvd');
  }
  // Re-read the chart colours from the tokens both attributes just switched, so
  // every subsequent chart build picks up the new appearance.
  refreshChartTheme();
  // The Forecast calendar's ink is worked out here, not by omarchyPalette, because the percentile tints it sits on
  // depend on the mode and colour-blind state that were set just above.
  const calendarInk = palette && omarchyCalendarInk(palette.tokens['--text'], palette.tokens['--surface'], chartChannels.pct);
  if (calendarInk) rootStyle.setProperty(OMARCHY_CALENDAR_INK_TOKEN, calendarInk);
  else rootStyle.removeProperty(OMARCHY_CALENDAR_INK_TOKEN);
  // Theme-complementary brand assets: the header wordmark (light-ink for the
  // dark surface vs dark-ink for the light one) and the apple-touch/PWA tile.
  // Capture each DARK default from its HTML attribute once (before the first
  // overwrite), then swap to the light variant in light mode. The favicon is NOT
  // swapped here: it has its own dark/light pair driven by the OS/browser tab theme
  // (prefers-color-scheme in <head>), independent of this in-app theme swap.
  const wordmark = document.getElementById('brandWordmark');
  if (wordmark) {
    if (fgDarkSources.wordmark === null) fgDarkSources.wordmark = wordmark.getAttribute('src');
    wordmark.setAttribute('src', isLight ? FG_WORDMARK_LIGHT : /** @type {string} */ (fgDarkSources.wordmark));
  }
  const touchIcon = document.getElementById('appleTouchIcon');
  if (touchIcon) {
    if (fgDarkSources.touch === null) fgDarkSources.touch = touchIcon.getAttribute('href');
    touchIcon.setAttribute('href', isLight ? FG_TOUCH_LIGHT : /** @type {string} */ (fgDarkSources.touch));
  }
}
