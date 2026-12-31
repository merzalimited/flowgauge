// ============================================================================
// INIT
// ============================================================================
// One-click sample dataset for the start screen, and the hosted demo's opening board.
// Fetches the SYNTHETIC showcase fixture that ships alongside index.html
// (fixtures/generate-demo-showcase.mjs is the generator; FIXTURES.md §2 has the
// provenance — a fictional team authored to light up every capability: named
// statuses, full transition timeline → Cycle/Wait/FE, breakdown groups, waste
// split, flagged blockers, aging outliers) and enters the exact same parse path
// as an upload. persist=false on purpose: the sample is a guided tour, not the
// user's data — it must never clobber a previously cached real dataset (mirrors
// snapshot restore). An `automatic` load is the hosted demo opening itself: it counts
// no usage event and yields to a dataset the visitor loaded while it was fetching.
// The CTA only renders over http(s): on file:// the browser
// refuses fetch() of sibling files, so the button would be a dead end — hide it
// (and its hint) and let drop/upload carry; the hard constraint "works by
// double-clicking index.html" stays intact.
const SAMPLE_CSV = { url: 'fixtures/jira_demo_showcase.csv', name: 'sample-team-board.csv' };
// Keep the static sample evergreen: shift every timestamp forward by the WHOLE
// WEEKS elapsed since the fixture's own newest timestamp. Whole weeks — not days
// — so the weekday rhythm (weekday-only transitions, weekend throughput zeros)
// survives the shift; within the residual <7 days the data reads "fresh as of
// this week". The shift base is DERIVED from the bytes, not configured: a
// hand-synced anchor const drifted out of date the moment someone regenerated
// the fixture without it, and floor((now − newest)/week) guarantees the shifted
// newest stamp always lands within [now − 7d, now] — never in the future.
// Format-targeted: the generator emits every date as YYYY-MM-DDTHH:mm:ss.SSS,
// offsetless (synthetic data carries no real timezone provenance), so one regex
// covers them all and can't touch issue keys or labels.
const SAMPLE_STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/g;
// The weeks to shift by; 0 leaves the dates as they are.
/** @param {string} csvText @param {number} [nowMs] */
function sampleWeeksElapsed(csvText, nowMs) {
  let newest = -Infinity;
  for (const m of csvText.match(SAMPLE_STAMP) || []) {
    const ms = Date.parse(m + 'Z');
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  const weeks = Math.floor(((nowMs ?? Date.now()) - newest) / (7 * MS_PER_DAY));
  return Number.isFinite(weeks) ? Math.max(0, weeks) : 0;
}
/** @param {string} csvText @param {number} [nowMs] */
function shiftSampleDatesWholeWeeks(csvText, nowMs) {
  const weeks = sampleWeeksElapsed(csvText, nowMs);
  if (!weeks) return csvText;
  return csvText.replace(SAMPLE_STAMP, m => {
    // Parse and re-emit in UTC space: a naive (offsetless) stamp has no real
    // instant to preserve, so treating it as UTC for the arithmetic keeps a
    // whole-week shift exact and DST-proof, while the emitted string still
    // carries no offset. Do NOT round-trip via local getters.
    const ms = Date.parse(m + 'Z');
    // A malformed lookalike (e.g. month 99 in some host's error page) must pass
    // through untouched — new Date(NaN).toISOString() would THROW and surface
    // as a bogus "could not load" banner.
    if (!Number.isFinite(ms)) return m;
    return new Date(ms + weeks * 7 * MS_PER_DAY).toISOString().slice(0, 23);
  });
}
async function loadSampleData({ automatic = false } = {}) {
  if (!automatic) trackEvent('sample_loaded');
  const generation = state.loadGeneration;
  const superseded = () => automatic && generation !== state.loadGeneration;
  const btn = /** @type {HTMLButtonElement|null} */ (document.getElementById('loadSampleBtn'));
  const original = btn ? [...btn.childNodes] : null;
  if (btn) { btn.disabled = true; btn.textContent = 'Loading sample…'; }
  // One deadline for the headers and the body, so a stalled load ends in the error and a retry.
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(new Error('no complete response after 30 seconds')), 30_000);
  try {
    const res = await fetch(SAMPLE_CSV.url, { signal: abort.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const fixture = await res.text();
    const now = Date.now();
    const text = shiftSampleDatesWholeWeeks(fixture, now);
    if (superseded()) return;
    // A host can answer this address with a web page and HTTP 200: refuse it before the upload parser sees it.
    const header = text.split('\n', 1)[0];
    if (!TRANSITION_REQUIRED_COLS.every(col => header.includes(col))) throw new Error('the response is not the sample CSV');
    // Seed the sample workflow CONFIGURED, not raw: its review/release queues are
    // wait stages, so Active/Flow Efficiency read like a curated board (the
    // realistic 15–40% knowledge-work band the FE tooltip describes) instead of
    // the ~100% every fresh transition import shows pre-configuration. Same
    // stash the snapshot-restore path uses — normalizeRows writes it under the
    // sample workflow's own signature. Re-loading the sample deliberately
    // resets any stage edits the visitor made on it: the sample is a tour.
    state.pendingStatusOverrides = {
      'Code Review':       { category: 'wait', name: 'Code Review' },
      'Ready for Release': { category: 'wait', name: 'Ready for Release' },
    };
    // The sample is a fresh dataset, as an upload is (mirrors parseCSV): it starts from
    // detection, not a stale M/d⇄d/M override, and `fresh` drops a From/To anchored to
    // the user's prior CSV, which would filter out every (near-now, shifted) sample row.
    // The sample is a curated, pre-configured board (its stages are hand-picked above),
    // so it counts as confirmed for the tour — mirrors the user clicking "looks right".
    // Only when its own commit landed: a refused load keeps whatever was loaded before,
    // so the row count cannot tell the sample from that dataset, and confirming would mark a board the visitor never confirmed.
    if (!parseCSVFromText(text, SAMPLE_CSV.name, /* persist */ false, { fresh: true, view: { slashDateOverride: null }, sampleWeeks: sampleWeeksElapsed(fixture, now) })) return;
    confirmInferredCategories();
    // Fetched now so that opening Usage later needs no network; a failure is told, and retried, when Usage opens.
    if (usageSampleBuild()) usageSampleFile().catch(() => {});
  } catch (err) {
    if (!superseded()) showError(`Could not load the sample dataset (${/** @type {Error} */ (err).message}). It ships next to index.html at ${SAMPLE_CSV.url}.`);
  } finally {
    clearTimeout(deadline);
    // Re-arm UNCONDITIONALLY (review fix). The parse path handles its own
    // failures without throwing, and a superseded load returns early — without this the
    // button would stay disabled on "Loading sample…" forever. On success the dashboard
    // has taken over and the hidden button's state is moot, so the restore is harmless there.
    if (btn) { btn.disabled = false; btn.replaceChildren(.../** @type {ChildNode[]} */ (original)); }
  }
}
// CSV upload, everywhere but the hosted demo, which takes no CSV. The upload
// buttons (header + empty-state) proxy the hidden #fileInput. Real <button>s, not
// <label for>s: labels never enter the tab order, so keyboard users couldn't trigger
// an upload at all; buttons can, and the global :focus-visible ring covers them.
if (!isHostedDemo()) {
  const fileInput = /** @type {HTMLInputElement} */ (document.getElementById('fileInput'));
  fileInput.addEventListener('change', () => {
    const file = /** @type {FileList} */ (fileInput.files)[0];
    if (file) parseCSV(file);
  });
  for (const id of ['uploadCsvBtn', 'headerUploadBtn']) {
    document.getElementById(id)?.addEventListener('click', () => fileInput.click());
  }
}
// Eject chip: the eject button is rebuilt on every load (setFileStatus), so a DELEGATED listener on
// the stable #fileStatus span keeps the wiring once. ejectLoadedDataset owns what eject does.
document.getElementById('fileStatus')?.addEventListener('click', (e) => {
  if (!/** @type {Element} */ (e.target).closest('.file-chip__eject')) return;
  ejectLoadedDataset();
});
(function wireSampleData() {
  const btn = document.getElementById('loadSampleBtn');
  if (!btn) return;
  // The Tauri shell serves via tauri://, which passes this file:-only
  // gate — and a relative fetch DOES resolve under tauri:, verified by the
  // real-shell smoke test (docs/desktop-shell.md). So the desktop build shows the
  // sample button and loads the fixture; no IS_DESKTOP gate is needed here.
  if (location.protocol === 'file:') {
    // A relative fetch cannot resolve under file:, so the sample cannot load there: hide its button.
    btn.style.display = 'none';
    return;
  }
  btn.addEventListener('click', () => loadSampleData());
})();

// Drag-and-drop CSV upload. Without these handlers the browser would navigate to the dropped file,
// discarding the session (and any in-progress filters/snapshots). preventDefault on
// dragover is required for the 'drop' event to fire at all. Wired on the document so a
// drop anywhere on the page works (first upload or replacing a loaded dataset). The hosted
// demo still cancels the drop, but reads nothing and says where to open the file.
(function wireDropZone() {
  /** @type {(e: DragEvent) => boolean} */
  const isFileDrag = e => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const emptyState = () => document.getElementById('emptyState');
  document.addEventListener('dragover', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    const es = emptyState();
    if (es && !isHostedDemo()) es.classList.add('drag-over');
  });
  document.addEventListener('dragleave', e => {
    // Only clear the affordance when the cursor actually leaves the window.
    if (e.relatedTarget) return;
    const es = emptyState();
    if (es) es.classList.remove('drag-over');
  });
  document.addEventListener('drop', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    const es = emptyState();
    if (es) es.classList.remove('drag-over');
    if (isHostedDemo()) {
      showError('This web demo does not open CSV files. Open your own CSV in Flowgauge Desktop.');
      return;
    }
    const file = /** @type {DataTransfer} */ (e.dataTransfer).files && /** @type {DataTransfer} */ (e.dataTransfer).files[0];
    if (file) parseCSV(file);
  });
})();

// Publish the sticky chrome's height as --chrome-h on the root. The Filters
// drawer is position:fixed, so its CSS cannot see where the chrome ends, and the
// chrome's height moves with width (the tab pill wraps below 700px), with the actions
// the strip ships, and at first load (#viewmodeStrip is display:none until data lands,
// so a one-shot measurement here would see only the header). .sticky-top is the first
// thing in <body> and sticks at top:0, so its height is also its bottom edge in viewport
// coordinates at any scroll. Root-scoped on purpose: the drawer is rebuilt with
// #dashboardContent, the value is not.
new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty('--chrome-h', `${entry.target.getBoundingClientRect().height}px`);
}).observe(/** @type {Element} */ (document.querySelector('.sticky-top')));

// Inject the live-connect surface into the storefront — DESKTOP ONLY. It
// self-gates (if (!IS_DESKTOP) return), so the web build never gets the
// [data-live-connect] panel in the DOM (the desktop-seam web-invariant). Runs
// here because #emptyState is in the parsed DOM by the time init runs.
renderLiveConnectPanel();
// GitHub's panel, read-only sign-in by device flow, sits beside Jira's in the storefront's
// Connect a source card: same self-gate.
renderGithubConnectPanel();
if (IS_DESKTOP) {
  const secondaryActions = /** @type {HTMLElement} */ (document.querySelector('.empty-state-ctas'));
  secondaryActions.classList.replace('empty-state-ctas', 'connect-secondary-actions');
  /** @type {HTMLElement} */ (document.getElementById('loadSampleBtn')).classList.replace('btn-primary', 'btn-ghost');
  /** @type {HTMLElement} */ (document.getElementById('liveConnectStack')).append(secondaryActions);
  if (window.__FLOWGAUGE_OS__ === 'linux') document.documentElement.dataset.chrome = 'opaque';
  /** @type {HTMLElement} */ (document.getElementById('headerUploadBtn')).remove();
}
// Before the sample board loads and wireTabStrip runs, so the tab can be restored and pressed.
if (IS_DESKTOP || isHostedDemo()) {
  insertHtml(/** @type {HTMLElement} */ (document.getElementById('tabStrip')), 'beforeend',
    html`<button type="button" data-tab="usage" aria-pressed="false">${icon('bar-chart', 'sm')}Usage</button>`);
}
// The hosted demo is a sample-board showcase: no CSV upload control exists on it, the
// primary action is the desktop download, and it opens on the sample board.
if (isHostedDemo()) {
  /** @param {string} id */
  const desktopLink = id => html`<a id="${id}" class="btn btn-primary" href="https://flowgauge.app/#desktop-details" data-icon-tip="Use your own Jira, GitHub, CSV exports and local AI usage. Installers are not published yet.">${icon('download')}<span>Download <span class="desktop-link-brand">Flowgauge </span>Desktop</span></a>`;
  const headerUpload = /** @type {HTMLElement} */ (document.getElementById('headerUploadBtn'));
  insertHtml(headerUpload, 'beforebegin', desktopLink('headerDesktopLink'));
  headerUpload.remove();
  insertHtml(/** @type {HTMLElement} */ (document.querySelector('.empty-state-ctas')), 'afterbegin', desktopLink('startDesktopLink'));
  /** @type {HTMLElement} */ (document.getElementById('uploadCsvBtn')).remove();
  /** @type {HTMLElement} */ (document.getElementById('fileInput')).remove();
  /** @type {HTMLElement} */ (document.getElementById('loadSampleBtn')).classList.replace('btn-primary', 'btn-ghost');
  setHtml(/** @type {Element} */ (document.querySelector('.empty-state-intro')), html`<p>Use Flowgauge Desktop with your own Jira, GitHub, CSV exports and local AI usage. Installers are not published yet, but you can build it from source today.</p><a href="https://github.com/merzalimited/flowgauge/blob/main/docs/BUILD-FROM-SOURCE.md">Build Flowgauge from source</a>`);
  /** @type {HTMLElement} */ (document.getElementById('localPill')).dataset.iconTip = 'This demo opens on a made-up sample board. Nothing is uploaded.';
  insertHtml(/** @type {HTMLElement} */ (document.getElementById('localPill')), 'afterend', html`<span class="board-switcher-source" id="sampleChip" hidden>Sample</span>`);
  loadSampleData({ automatic: true });
}
wireTabStrip();

// The window bar: the desktop shell has no system title bar, so the header drags the window
// and draws the controls the shell's kind names. The kind is a closed set the shell injects; the web
// build, an unknown kind and a shell that sent none draw nothing.
/** @type {Record<'minimise'|'maximise'|'close', {id: string, label: string, tip: string, maximisedTip?: string, iconHtml: SafeHtml, command: 'plugin:window|minimize'|'plugin:window|toggle_maximize'|'plugin:window|close'}>} */
const WINDOW_BAR_CONTROLS = {
  minimise: { id: 'windowMinimiseBtn', label: 'Minimise window', tip: 'Minimise', iconHtml: icon('minus'), command: 'plugin:window|minimize' },
  maximise: { id: 'windowMaximiseBtn', label: 'Maximise or restore window', tip: 'Maximise', maximisedTip: 'Restore Down', iconHtml: icon('square'), command: 'plugin:window|toggle_maximize' },
  close: { id: 'windowCloseBtn', label: 'Close window', tip: 'Close', iconHtml: icon('close'), command: 'plugin:window|close' },
};
const WINDOW_BAR_KINDS = {
  'traffic-lights': [],
  'controls': [WINDOW_BAR_CONTROLS.minimise, WINDOW_BAR_CONTROLS.maximise, WINDOW_BAR_CONTROLS.close],
  'close-only': [WINDOW_BAR_CONTROLS.close],
};
const windowBarKind = window.__FLOWGAUGE_WINDOW_BAR__;
if (IS_DESKTOP && Object.hasOwn(WINDOW_BAR_KINDS, /** @type {string} */ (windowBarKind))) {
  const header = /** @type {HTMLElement} */ (document.querySelector('header'));
  header.dataset.windowBar = windowBarKind;
  header.setAttribute('data-tauri-drag-region', 'deep');
  // An <img> starts a native HTML drag, which would pull the wordmark out of the window as a file.
  /** @type {HTMLElement} */ (document.getElementById('brandWordmark')).draggable = false;
  if (windowBarKind === 'traffic-lights') {
    // macOS: a double-click on blank header space goes to the shell's own title bar command, which follows the
    // user's system setting, instead of Tauri's toggle. Tauri's drag script keeps its verdict private, so this
    // mirrors its clickable list and its same-point rule; a Tauri bump re-checks both on a Mac.
    const WINDOW_BAR_CLICKABLE = 'a, button, input, select, textarea, label, summary, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"]), [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';
    /** @type {(target: Element) => boolean} */
    const isBlankHeader = (target) => header.contains(target) && !header.contains(target.closest(WINDOW_BAR_CLICKABLE));
    /** @type {{x: number, y: number}|undefined} */
    let pressed;
    document.addEventListener('mousedown', (e) => {
      if (e.detail < 2) return;
      pressed = { x: e.clientX, y: e.clientY };
      // Tauri's drag script returns on the second press and beyond without preventing its default, so WebKit would select nearby header text.
      if (isBlankHeader(/** @type {Element} */ (e.target))) e.preventDefault();
    }, true);
    document.addEventListener('mouseup', (e) => {
      // The Mac keeps counting clicks at one spot within its double-click speed, so the fourth click is a second double-click.
      if (e.button !== 0 || e.detail < 2 || e.detail % 2 || !pressed || e.clientX !== pressed.x || e.clientY !== pressed.y) return;
      if (!isBlankHeader(/** @type {Element} */ (e.target))) return;
      e.stopPropagation();
      /** @type {NonNullable<ReturnType<typeof tauriInvoke>>} */ (tauriInvoke())('title_bar_double_click');
    }, true);
  }
  const controls = WINDOW_BAR_KINDS[/** @type {keyof typeof WINDOW_BAR_KINDS} */ (windowBarKind)];
  if (controls.length) {
    const windowControls = document.createElement('div');
    windowControls.className = 'window-controls';
    windowControls.id = 'windowControls';
    for (const control of controls) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = control.id;
      btn.className = 'btn btn-icon';
      btn.dataset.iconTip = control.tip;
      btn.setAttribute('aria-label', control.label);
      setHtml(btn, control.iconHtml);
      btn.addEventListener('click', () => /** @type {NonNullable<ReturnType<typeof tauriInvoke>>} */ (tauriInvoke())(control.command));
      if (control.maximisedTip) {
        // The tip follows the window however it was maximised or restored: read it at start-up and on every resize.
        const syncTip = async () => { btn.dataset.iconTip = (await /** @type {NonNullable<ReturnType<typeof tauriInvoke>>} */ (tauriInvoke())('plugin:window|is_maximized')) ? control.maximisedTip : control.tip; };
        syncTip();
        window.__TAURI__.event.listen('tauri://resize', syncTip);
      }
      windowControls.append(btn);
    }
    /** @type {Element} */ (header.querySelector('.header-row')).after(windowControls);
  }
}

// The header's Boards switcher, desktop only, its first read of the boards saved on this device, and the Try again
// of a saved copy that loads fresh by itself.
if (IS_DESKTOP) {
  mountBoardSwitcher();
  mountBoardSync();
}

// Inject the persistent "Change board / Disconnect" header chip + menu — DESKTOP ONLY,
// self-gated like the connect panel above. Lives in #viewmodeStrip (survives renderDashboard);
// renderLiveBoardControl() (called from refresh) shows it only while live data is loaded.
initLiveBoardControl();
// The GitHub chip beside it: Check sign-in and Disconnect while a dataset hides the card.
initGithubChip();

// The appended desktop timing probe waits on these startup promises.
/* exported jiraRehydrated, githubStart */
const { jiraRehydrated, githubStart } = IS_DESKTOP ? liveBoardStartup()
  : { jiraRehydrated: Promise.resolve(), githubStart: Promise.resolve() };
usageAutoRegenerate();

// Buy Me a Coffee is a WEB-only tip jar. Apple's App Store rules (Guideline 3.1.1) forbid links
// to external purchase/donation mechanisms inside the app, so strip it from the footer on the
// DESKTOP build. The link + its leading " · " separator are wrapped in .footer-support, so
// removing the wrapper leaves no orphan separator. Web keeps the link (tests/page-footer.spec.ts).
if (IS_DESKTOP) document.querySelector('.page-footer .footer-support')?.remove();

// The "Local · no upload" badge is the WEB funnel's reassurance to a visitor deciding whether to
// trust the app with a file. A desktop user has already chosen the app, so strip it from the header
// on the DESKTOP build, whether or not a window bar is drawn. Web keeps it (tests/desktop-seam.spec.ts).
if (IS_DESKTOP) document.querySelector('header .local-pill')?.remove();

if (IS_DESKTOP) {
  /** @type {HTMLElement} */ (document.getElementById('appearancePreferencesCopy')).textContent = 'Display preferences for this app. They apply to every dataset and persist between visits.';
  /** @type {HTMLElement} */ (document.getElementById('overrideStorageLocation')).textContent = 'this app';
}

// Desktop privacy copy: the shell ships the WEB wording ("runs entirely in your
// browser"), which is false in the native app. The machine-accurate desktop copy lives in
// the two inert templates #privacyIntroDesktop and #privacyHostingNoteDesktop in
// src/shell/03-shell.html; on the desktop build each replaces its web node. It says a
// CSV never leaves the machine, and board DATA travels only between the machine and the
// service whose board it is, never our servers. That claim is scoped to board data on purpose: the “Connect with
// Jira” sign-in posts its authorization code to the Flowgauge OAuth relay
// (workers/oauth-relay.js), so the unqualified "the connection goes only between your
// machine and Atlassian" is FALSE and must not come back. Naming Atlassian as the sole
// service is equally false: the app reads Project content or repository issues from GitHub's
// own API under the user's token (src-tauri/src/github.rs), so every destination clause
// names both or it excludes a real one. The host is deliberately NOT spelt here: a byte
// guard (tests/github-connect.spec.ts) keeps every GitHub endpoint out of the artifact,
// and it cannot tell a comment from a fetch, which is what makes it worth having. Static,
// top-level nodes (persist across renderDashboard), so a one-shot swap holds; the
// footer note is handled inline in its template. The start screen's heading names the desktop app's two jobs,
// flow and AI cost. Its copy replaces the browser demo introduction.
// Anti-regression: tests/desktop-privacy-copy.spec.ts.
if (IS_DESKTOP) {
  const intro = document.querySelector('.empty-state-intro');
  if (intro) intro.textContent = 'Everything runs on your machine; your board data never touches our servers.';
  setHtml(/** @type {Element} */ (document.querySelector('#emptyState h2')), html`Check the flow.<br>Mind the cost.`);
  /** @type {HTMLElement} */ (document.getElementById('privacyIntro')).replaceWith(/** @type {HTMLTemplateElement} */ (document.getElementById('privacyIntroDesktop')).content.cloneNode(true));
  /** @type {HTMLElement} */ (document.getElementById('privacyHostingNote')).replaceWith(/** @type {HTMLTemplateElement} */ (document.getElementById('privacyHostingNoteDesktop')).content.cloneNode(true));
  const copiedHistory = /** @type {HTMLElement} */ (document.getElementById('privacyCopiedHistory'));
  const copiedParagraphs = copiedHistory.querySelectorAll('p');
  /** @type {HTMLElement} */ (document.getElementById('privacyIntro')).append(...Array.from(copiedParagraphs, paragraph => paragraph.cloneNode(true)));
  /** @type {HTMLElement} */ (document.getElementById('privacyHostingDetail')).append(' ', Array.from(copiedParagraphs, paragraph => paragraph.textContent).join(' ').replace(/\s+/g, ' ').trim());
  copiedHistory.hidden = true;
  // The web sentence below claims the bundled open-source libraries are "listed in
  // THIRD-PARTY-LICENSES.txt" — true on web, but INCOMPLETE (and so false) on desktop:
  // the native app also bundles Rust crates that file doesn't cover. Swap in both
  // attribution files, with buttons (not links — a Tauri window has no back button,
  // so navigating it to a text file would strand the user): one opens the Rust notices
  // via the open_third_party_notices Rust command, the other the in-modal licence view.
  // Anti-regression: desktop-privacy-copy.spec.ts, license-view.spec.ts.
  const thirdParty = document.getElementById('privacyThirdParty');
  if (thirdParty) {
    setHtml(thirdParty, html`These terms cover Flowgauge's own code and design. They do <strong>not</strong> restrict your own Jira data, which stays on your machine as described above, and they don't affect the separately licensed open-source libraries it bundles: the web libraries are listed in <code>THIRD-PARTY-LICENSES.txt</code>, and the native app additionally bundles open-source Rust crates, listed in <code>THIRD-PARTY-RUST-LICENSES.txt</code> (<button type="button" class="linklike" id="rustNoticesLink">open notices</button>). The full terms are in the <button type="button" class="linklike" id="licenseLink">LICENSE</button> file.`);
    const rustBtn = /** @type {HTMLElement} */ (document.getElementById('rustNoticesLink'));
    rustBtn.addEventListener('click', async () => {
      const invoke = tauriInvoke();
      try {
        if (!invoke) throw new Error('no Tauri invoke bridge');
        await invoke('open_third_party_notices');
      } catch (e) {
        console.warn('open_third_party_notices failed:', e);
        rustBtn.replaceWith('couldn\'t open it — the file ships inside the application bundle');
      }
    });
  }
}
// file:// refuses fetch(), so the double-clicked build keeps the native LICENSE link.
if (location.protocol !== 'file:' || IS_DESKTOP) {
  const licenseLink = /** @type {HTMLElement} */ (document.getElementById('licenseLink'));
  licenseLink.addEventListener('click', e => {
    e.preventDefault();
    openLicenseView(licenseLink, 'LICENSE', 'the licence text');
  });
}
// The notices name becomes a control only where the sibling file can be fetched; the desktop
// copy names its own attribution files.
if (location.protocol !== 'file:' && !IS_DESKTOP) {
  const noticesLink = document.createElement('button');
  noticesLink.type = 'button';
  noticesLink.className = 'linklike';
  noticesLink.id = 'noticesLink';
  noticesLink.textContent = 'THIRD-PARTY-LICENSES.txt';
  noticesLink.addEventListener('click', () => {
    openLicenseView(noticesLink, 'THIRD-PARTY-LICENSES.txt', 'the third-party notices');
  });
  /** @type {HTMLElement} */ (document.getElementById('noticesName')).replaceWith(noticesLink);
}
/** @type {HTMLElement} */ (document.getElementById('licenseBack')).addEventListener('click', closeLicenseView);

// Initialise the tooltip popover system on page load (it operates by delegation
// so this just registers global listeners — nothing user-visible until a tip
// trigger appears).
tooltipSystem.init();

// Initialise the snapshot menu wiring. Renders the count badge from any
// previously-saved snapshots on first load.
initSnapshotSystem();

// Initialise the Export panel (button + Download CSV wiring). Available on both
// web and desktop — export has no persistence, so unlike Snapshots it isn't
// gated on IS_DESKTOP.
initExportSystem();

// Initialise the notifications tray (bell + panel). The bell is hidden until an
// advisory is dismissed; renderNotifBell() (called from refresh) drives its state.
initNotificationsTray();

// Load and apply persisted appearance preferences before anything renders.
// Must run before the first renderDashboard / rehydration so the initial paint
// already reflects the user's choice (no flash-of-dark-theme in light mode).
(function initAppearance() {
  try {
    const t = localStorage.getItem('flowDash.theme');
    if (t === 'light' || t === 'system') state.theme = t;
    const cvd = localStorage.getItem('flowDash.cvdPalette');
    if (cvd === '1') state.cvdPalette = true;
    if (localStorage.getItem('flowDash.omarchyLook') === 'standard') state.omarchyLook.follow = false;
  } catch (_) {}
  // The desktop shell injects this global only once it has proven an Omarchy system. A shell-level
  // control, so it may gate on IS_DESKTOP.
  if (IS_DESKTOP && window.__FLOWGAUGE_OMARCHY__ !== undefined) {
    state.omarchyLook.available = true;
    if (state.omarchyLook.follow) state.omarchyLook.palette = omarchyPalette(window.__FLOWGAUGE_OMARCHY__);
    /** @type {HTMLElement} */ (document.querySelector('#themeToggle [data-theme-val="omarchy"]')).hidden = false;
    setInterval(pollOmarchyTheme, OMARCHY_THEME_POLL_MS);
  }
  applyAppearance();
})();

// Wire the appearance popover (header button + top-level panel). Must run AFTER
// initAppearance above so the controls' first sync reflects the persisted state.
initAppearancePanel();
initToolsPanel();
initBreakdownMenu();

// Brand wordmark = "home": scroll back to the top of the current view. It must
// NEVER wipe the loaded dataset (an accidental click should be harmless), so it
// only scrolls — no reset, no reload.
document.getElementById('brandHome')?.addEventListener('click', () => {
  window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
});

// Wire the persistent controls UI: the Filters drawer toggle (in the strip) and the
// stage-editor modal's close button + backdrop (top-level, outside #dashboardContent).
// The drawer's INNER buttons (#filtersClose, #editStagesBtn) are wired in
// attachControlListeners because renderDashboard rebuilds them.
document.getElementById('filtersToggle')?.addEventListener('click', toggleFiltersDrawer);
// Click-away closes the (non-modal) filters drawer. 'Outside' here is the live
// dashboard, so a click both interacts with it AND dismisses the drawer — the common
// "I'm done filtering" gesture. mousedown (not click) so a text-selection that starts
// inside the drawer and releases outside doesn't count. Excluded: the drawer itself, the
// toggle (its own handler manages open/close), any pinned help tooltip spawned from a
// drawer (i), and the view tabs: the drawer clears the chrome so the tabs are
// reachable while filtering, and switching view is not "done filtering". The strip's
// other actions still count as outside. Esc and the × still close it too. Capture phase:
// Tauri's drag script stops the event on a drag region before a bubble-phase listener sees it.
document.addEventListener('mousedown', e => {
  const drawer = document.getElementById('controlsCollapsible');
  if (!drawer || !drawer.classList.contains('open')) return;
  if (!(e.target instanceof Element)) return;   // text/document targets have no .closest()
  if (e.target.closest('#controlsCollapsible')) return;
  if (e.target.closest('#filtersToggle')) return;
  if (e.target.closest('.tooltip-popover')) return;
  if (e.target.closest('.tab-strip')) return;
  closeFiltersDrawer();
}, true);
document.getElementById('stageEditorClose')?.addEventListener('click', closeStageEditorModal);
document.getElementById('stageEditorBackdrop')?.addEventListener('click', closeStageEditorModal);
document.getElementById('privacyClose')?.addEventListener('click', closePrivacyModal);
document.getElementById('privacyBackdrop')?.addEventListener('click', closePrivacyModal);
document.getElementById('privacyLink')?.addEventListener('click', openPrivacyModal);
document.getElementById('localPill')?.addEventListener('click', openPrivacyModal);

// Wire up the side panel's backdrop and Escape key. These are global so they
// work for any future panel triggers, not just Aging WIP.
/** @type {HTMLElement} */ (document.getElementById('detailBackdrop')).addEventListener('click', closeItemDetail);

// Native tile actions share one dispatch path for pointer, Enter and Space.
/** @param {HTMLElement|null} tileAction */
function runKpiTileAction(tileAction) {
  const action = tileAction?.dataset.kpiAction;
  if (action === 'open-blocked-list') openBlockedItemsPanel();
  else if (action === 'open-bugs-list') openBugListPanel();
  else if (action === 'open-closed-bugs-list') openClosedBugListPanel();
  else if (action === 'quality-flow') openBugFlowPanel();
  else if (action === 'quality-coverage' || action === 'bug-rate' || action === 'returned') openQualityCoveragePanel(action);
}
document.addEventListener('click', e => {
  if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
  const mode = e.target.closest('button[data-quality-mode]')?.getAttribute('data-quality-mode');
  if (mode === 'weekly' || mode === 'backlog') {
    state.qualityMode = mode;
    renderBugChart();
    return;
  }
  const tileAction = /** @type {HTMLButtonElement|null} */ (e.target.closest('button[data-kpi-action]'));
  if (!tileAction) return;
  // Safari leaves clicked buttons unfocused; capture the opener for return focus.
  tileAction.focus();
  runKpiTileAction(tileAction);
});
// Blocker cluster row clicks. Each row in the clustered card opens
// the blocked-items panel filtered to that cluster's subset. We construct the
// filter predicate from data-cluster-kind / data-cluster-key on the button.
document.addEventListener('click', e => {
  if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
  const row = /** @type {HTMLButtonElement|null} */ (e.target.closest('.blocker-cluster-row'));
  if (!row || row.disabled) return;
  const kind = row.dataset.clusterKind;
  const key  = row.dataset.clusterKey;
  if (!kind || !key) return;
  const now = new Date();
  /** @type {((r: NormalizedIssue) => boolean)|null} */
  let filter = null;
  /** @type {string|null} */
  let eyebrow = null;
  /** @type {string|null} */
  let subtitle = null;
  if (kind === 'age') {
    // key looks like "0-3" or "14-inf"
    const [lo, hi] = key.split('-');
    const minDays = parseFloat(lo);
    const maxDays = hi === 'inf' ? Infinity : parseFloat(hi);
    filter = (r) => {
      if (!r.created) return false;
      const age = (now.getTime() - r.created.getTime()) / MS_PER_DAY;
      return age >= minDays && age < maxDays;
    };
    eyebrow = `Blocked \u00b7 ${minDays}\u2013${maxDays === Infinity ? '\u221E' : maxDays} days old`;
    subtitle = `age bucket`;
  } else if (kind === 'status') {
    // The '(unknown)' sentinel (13-blocker-clusters.js's byStatus grouping) is a
    // synthesized label for rows with a falsy r.status — no real row's r.status
    // literally equals that string, so matching it verbatim would always open an
    // empty panel that contradicts the count just clicked. Match the falsy
    // condition itself instead, and say so honestly in the eyebrow.
    filter = key === '(unknown)' ? (r) => !r.status : (r) => r.status === key;
    eyebrow = key === '(unknown)' ? 'Blocked in (unknown status)' : `Blocked in ${key}`;
    subtitle = `current status`;
  } else if (kind === 'label') {
    filter = (r) => Array.isArray(r.labels) && r.labels.includes(key);
    eyebrow = `Blocked \u00b7 ${key}`;
    subtitle = `label`;
  } else if (kind === 'episodes') {
    // The blocked-episodes card: the row's cluster is looked up by key in the
    // clustering the card last rendered, so the panel lists exactly the episodes the row
    // counted (delivered items included), never a re-derived flagged-WIP subset.
    const bc = state.blockerClustering;
    if (bc && bc.clusters.some(c => c.key === key)) openBlockedEpisodesPanel({ source: { kind: 'cluster', key }, windowLabel: bc.windowLabel });
    return;
  } else if (kind === 'blocker') {
    // The blocking-tickets ranking: the episodes that waited on that ticket.
    const bc = state.blockerClustering;
    if (bc && bc.blockers.some(b => b.key === key)) openBlockedEpisodesPanel({ source: { kind: 'blocker', key }, windowLabel: bc.windowLabel });
    return;
  }
  if (filter) openBlockedItemsPanel({ filter, eyebrow: /** @type {string} */ (eyebrow), subtitle: /** @type {string} */ (subtitle) });
});
// In-tile segment + chip controls: SLE confidence picker, distribution
// marker toggles. Single delegated handler keyed off [data-kpi-seg] on the
// ancestor element. The kpi-seg's dataset name selects the dispatch path; the
// clicked button's data-val carries the new value (or the toggle key for
// multi-toggle chips). Persists every change to localStorage so the user's
// view survives reload.
document.addEventListener('click', e => {
  if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
  const scrollBtn = /** @type {HTMLElement|null} */ (e.target.closest('[data-kpi-scroll]'));
  if (scrollBtn) {
    const direction = Number(scrollBtn.dataset.kpiScroll);
    const row = document.getElementById('kpiRow');
    if (row && (direction === -1 || direction === 1)) row.scrollBy({ left: direction * row.clientWidth, behavior: 'instant' });
    return;
  }
  const btn = /** @type {HTMLButtonElement|null} */ (e.target.closest('[data-kpi-seg] button'));
  if (!btn || btn.disabled) return;
  const seg = /** @type {HTMLElement} */ (btn.closest('[data-kpi-seg]'));
  const kind = seg.dataset.kpiSeg;
  const val  = /** @type {string} */ (btn.dataset.val);
  if (kind === 'sle-confidence') {
    const n = parseInt(val);
    if (![70, 85, 95, 98].includes(n)) return;
    state.sleConfidence = /** @type {70|85|95|98} */ (n);
    try { localStorage.setItem('flowDash.sleConfidence', String(n)); } catch (err) {}
    renderKPIs();
  } else if (kind === 'dist-toggle') {
    if (!['p50', 'p70', 'p85', 'p95', 'p98'].includes(val)) return;
    // Don't let the user hide everything — at least one marker stays visible
    // so the spine isn't an empty horizontal line; if a click would zero out
    // the visible set, no-op. (Shared across the Lead + Cycle strips.)
    const next = { ...state.distVisible, [val]: !state.distVisible[val] };
    if (!Object.values(next).some(Boolean)) return;
    state.distVisible = next;
    try { localStorage.setItem('flowDash.distVisible', JSON.stringify(next)); } catch (err) {}
    renderKPIs();
  }
});
// Personalization: enters/exits Customise mode. Flips state.customising,
// toggles the body class that drives every ported customise-mode CSS rule
// (19-customise.css) and the button's own accent-filled/pressed state, then
// re-renders the KPI grid so the edit chrome (grip/controls/tray) appears or
// disappears. Session-only — never persisted (03-state.js), so a reload always
// starts with the mode off. A plain top-level function (not gated by
// state._customiseWired below) — only the LISTENERS need attach-once; calling
// this twice is harmless.
/** @param {boolean} on */
function setCustomising(on) {
  state.customising = on;
  document.body.classList.toggle('is-customising', on);
  const btn = document.getElementById('customiseBtn');
  if (btn) btn.setAttribute('aria-pressed', String(on));
  renderKPIs();
  // On exit (Done/Esc) the focused edit control was just removed by the re-render,
  // which would drop focus to <body>; return it to the Customise toggle so keyboard
  // users keep their place (the toggle is a persistent shell node).
  if (!on && btn) btn.focus();
}
// The quiet "✓ Saved" confirmation in the customise bar (README §Saved cue):
// fades in via .show, holds ~3s, fades out — the CSS transition (19-customise.css)
// is already gated on the app's global prefers-reduced-motion block.
function showSavedCue() {
  const cue = document.getElementById('savedCue');
  if (!cue) return;
  cue.classList.add('show');
  clearTimeout(/** @type {number|undefined} */ (state._savedCueTimer));
  state._savedCueTimer = setTimeout(() => cue.classList.remove('show'), 3000);
}

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  // Close the topmost open surface first: licence view > privacy modal > stage-editor modal > item-detail panel > coach chat window (full screen, or focus inside it) > breakdown menu > filters drawer > customise mode.
  if (!/** @type {HTMLElement} */ (document.getElementById('licenseView')).hidden) { closeLicenseView(); return; }
  if (document.getElementById('privacyModal')?.classList.contains('open')) { closePrivacyModal(); return; }
  if (document.getElementById('stageEditorModal')?.classList.contains('open')) { closeStageEditorModal(); return; }
  if (document.getElementById('detailPanel')?.classList.contains('open')) { closeItemDetail(); return; }
  if (document.getElementById('coachAiPanel')?.matches('.full, :focus-within')) { setCoachAiWindow('bubble'); return; }
  if (state.breakdownMenuOpen) { closeBreakdownMenu(); return; }
  if (document.getElementById('controlsCollapsible')?.classList.contains('open')) {
    closeFiltersDrawer();
    document.getElementById('filtersToggle')?.focus();
    return;
  }
  if (state.customising) setCustomising(false);
});

// Personalization: Customise mode button + edit-chrome wiring. Attach-once
// (mirrors the state._breakdownToggleWired guard idiom in attachControlListeners,
// 11-rendering.js) —
// #customiseBtn/#doneBtn/#resetLayoutBtn are PERSISTENT shell nodes (outside
// #dashboardContent, never rebuilt), so a second dataset load must not stack
// duplicate listeners on them.
if (!state._customiseWired) {
  state._customiseWired = true;

  document.getElementById('customiseBtn')?.addEventListener('click', () => setCustomising(!state.customising));
  document.getElementById('doneBtn')?.addEventListener('click', () => setCustomising(false));

  // Hide / restore — delegated (both #kpiRow and #hiddenTilesTray are rebuilt
  // per render, like every other in-tile control in this file). data-tile-hide/
  // data-cluster-hide push onto state.layout.hidden; data-tile-restore/
  // data-cluster-restore pull the matching id back out. Each persists, re-renders,
  // shows the saved cue, then moves focus per README's a11y checklist (hide →
  // focus the tray's Restore chip; restore → focus the tile/cluster's own ×).
  document.addEventListener('click', e => {
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    const hideBtn = /** @type {HTMLElement|null} */ (e.target.closest('[data-tile-hide], [data-cluster-hide]'));
    if (hideBtn) {
      const id = /** @type {string} */ (hideBtn.dataset.tileHide || hideBtn.dataset.clusterHide);
      // Paired tiles hide and restore together (tilePairFor); a lone distribution
      // strip has markers with no toggle row and a layout built for its partner.
      for (const pid of tilePairFor(id)) {
        if (!/** @type {KpiLayout} */ (state.layout).hidden.includes(pid)) /** @type {KpiLayout} */ (state.layout).hidden.push(pid);
      }
      persistLayout();
      renderKPIs();
      showSavedCue();
      /** @type {HTMLElement|null} */ (document.querySelector(`[data-tile-restore="${CSS.escape(id)}"], [data-cluster-restore="${CSS.escape(id)}"]`))?.focus();
      return;
    }
    const restoreBtn = /** @type {HTMLElement|null} */ (e.target.closest('[data-tile-restore], [data-cluster-restore]'));
    if (restoreBtn) {
      const id = /** @type {string} */ (restoreBtn.dataset.tileRestore || restoreBtn.dataset.clusterRestore);
      const restoring = tilePairFor(id);
      /** @type {KpiLayout} */ (state.layout).hidden = /** @type {KpiLayout} */ (state.layout).hidden.filter(x => !restoring.includes(x));
      persistLayout();
      // The tray reads this on the render below: when the restored tile cannot be
      // built right now it says nothing came back and why.
      state.hiddenTrayNotice = id;
      renderKPIs();
      showSavedCue();
      // Focus the restored item's × so the keyboard user lands on it. If nothing
      // rendered to hide, land on the tray's note saying why (it is what a screen
      // reader must hear next), and failing that on the Reset button in the
      // customise bar rather than dropping to <body>.
      /** @type {HTMLElement|null} */ (document.querySelector(`[data-tile-hide="${CSS.escape(id)}"], [data-cluster-hide="${CSS.escape(id)}"]`)
        || document.querySelector('#hiddenTilesTray .hidden-tray-note')
        || document.getElementById('resetLayoutBtn'))?.focus();
      return;
    }
    // Reorder — ← → move a tile within its cluster, ↑ ↓ move a whole cluster. The
    // move is relative to what's RENDERED (read from the DOM), so a hidden/absent
    // neighbour never eats a click (mirrors the stage editor). ← → are the
    // keyboard/AT path; drag shares moveTileInCluster.
    const moveBtn = /** @type {HTMLElement|null} */ (e.target.closest('[data-tile-move], [data-cluster-move]'));
    if (moveBtn) {
      const dir = Number(moveBtn.dataset.dir);
      const tileId = moveBtn.dataset.tileMove;
      let changed;
      if (tileId) {
        const clusterKey = /** @type {string} */ (moveBtn.dataset.cluster);
        const rendered = /** @type {HTMLElement[]} */ ([...document.querySelectorAll(`#kpiRow .kpi-cluster[data-group="${CSS.escape(clusterKey)}"] .kpi-group > .kpi[data-tile-id]`)])
          .map(el => /** @type {string} */ (el.dataset.tileId));
        changed = moveTileInCluster(clusterKey, tileId, dir, rendered);
      } else {
        const renderedKeys = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('#kpiRow .kpi-cluster[data-group]')]).map(el => /** @type {string} */ (el.dataset.group));
        changed = moveCluster(/** @type {string} */ (moveBtn.dataset.clusterMove), dir, renderedKeys);
      }
      if (changed) {
        persistLayout();
        renderKPIs();
        showSavedCue();
        // Re-focus a still-enabled move control on the item that moved (its
        // same-direction button may now be disabled at the new end).
        const sel = tileId
          ? `[data-tile-move="${CSS.escape(tileId)}"]`
          : `[data-cluster-move="${CSS.escape(/** @type {string} */ (moveBtn.dataset.clusterMove))}"]`;
        const controls = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll(sel)]);
        (controls.find(b => !b.disabled) || controls[0])?.focus();
      }
      return;
    }
  });

  // Reset to default layout — reversible (re-customising can hide/reorder again),
  // so no confirm dialog per README §B.
  document.getElementById('resetLayoutBtn')?.addEventListener('click', () => {
    state.layout = JSON.parse(JSON.stringify(DEFAULT_LAYOUT));
    persistLayout();
    renderKPIs();
    showSavedCue();
  });

  // Drag reorder: the pointer path over the ← → buttons. Grammar
  // mirrors the workflow stage editor (12-status-override-panel.js): drag is
  // initiated from the grip only (a dedicated typed payload), scoped WITHIN a
  // cluster, before/after decided by the pointer vs the target's horizontal
  // midpoint. It calls the SAME moveTileToTarget reorder helper — one model, so
  // drag can never diverge from the buttons. dragover runs in DnD "protected
  // mode" (getData() returns '' in every browser), so the source is tracked in a
  // closure, not read back from the event.
  const KPI_DND_TYPE = 'application/x-kpi-tile';
  /** @type {{id: string, cluster: string}|null} */
  let dragSrc = null;
  const clearDropMarks = () => document.querySelectorAll('#kpiRow .kpi.kpi-drop-before, #kpiRow .kpi.kpi-drop-after')
    .forEach(el => el.classList.remove('kpi-drop-before', 'kpi-drop-after'));

  document.addEventListener('dragstart', e => {
    const grip = e.target instanceof Element ? e.target.closest('.tile-grip') : null;
    if (!grip) return;
    const tile = /** @type {HTMLElement|null} */ (grip.closest('.kpi[data-tile-id]'));
    const cluster = /** @type {HTMLElement|null} */ (grip.closest('.kpi-cluster[data-group]'));
    if (!tile || !cluster) { e.preventDefault(); return; }
    dragSrc = { id: /** @type {string} */ (tile.dataset.tileId), cluster: /** @type {string} */ (cluster.dataset.group) };
    /** @type {DataTransfer} */ (e.dataTransfer).setData(KPI_DND_TYPE, dragSrc.id);
    /** @type {DataTransfer} */ (e.dataTransfer).effectAllowed = 'move';
    try { /** @type {DataTransfer} */ (e.dataTransfer).setDragImage(tile, 18, 12); } catch (_) { /* default ghost is fine */ }
    tile.classList.add('kpi-dragging');
  });
  document.addEventListener('dragover', e => {
    if (!dragSrc || !/** @type {DataTransfer} */ (e.dataTransfer).types.includes(KPI_DND_TYPE)) return;
    const tile = e.target instanceof Element ? /** @type {HTMLElement|null} */ (e.target.closest('#kpiRow .kpi[data-tile-id]')) : null;
    if (!tile || /** @type {HTMLElement|null} */ (tile.closest('.kpi-cluster[data-group]'))?.dataset.group !== dragSrc.cluster) return;
    if (tile.dataset.tileId === dragSrc.id) return;   // hovering the dragged tile
    e.preventDefault();
    clearDropMarks();
    const r = tile.getBoundingClientRect();
    tile.classList.add(e.clientX > r.left + r.width / 2 ? 'kpi-drop-after' : 'kpi-drop-before');
  });
  document.addEventListener('drop', e => {
    if (!dragSrc || !/** @type {DataTransfer} */ (e.dataTransfer).types.includes(KPI_DND_TYPE)) return;
    const tile = e.target instanceof Element ? /** @type {HTMLElement|null} */ (e.target.closest('#kpiRow .kpi[data-tile-id]')) : null;
    if (!tile || /** @type {HTMLElement|null} */ (tile.closest('.kpi-cluster[data-group]'))?.dataset.group !== dragSrc.cluster) { clearDropMarks(); return; }
    e.preventDefault();
    const after = tile.classList.contains('kpi-drop-after');
    clearDropMarks();
    if (moveTileToTarget(dragSrc.cluster, dragSrc.id, /** @type {string} */ (tile.dataset.tileId), after)) {
      persistLayout();
      renderKPIs();
      showSavedCue();
    }
  });
  document.addEventListener('dragend', () => {
    dragSrc = null;
    document.querySelectorAll('#kpiRow .kpi.kpi-dragging').forEach(el => el.classList.remove('kpi-dragging'));
    clearDropMarks();
  });
}
