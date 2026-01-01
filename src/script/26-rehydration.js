// ============================================================================
// REHYDRATION — restore last dataset from localStorage on page load.
// ============================================================================
// We don't auto-load silently; we show a small prompt in the empty state so
// the user can see what's about to come back (filename + how recently it was
// loaded) and decide. The first time a user lands here with nothing cached,
// no prompt appears at all.
(function initFromCache() {
  const meta = getCachedCsvMeta();
  const slot = document.getElementById('reloadPrompt');
  if (!meta || !slot) return;

  // Friendly relative time. We're not after precision — "yesterday" beats
  // "23h 47m ago" for the level of detail this UI needs.
  /** @param {Date} date */
  const ago = (date) => {
    const ms = Date.now() - date.getTime();
    const s = Math.floor(ms / 1000);
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return `${plural(m, 'minute')} ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${plural(h, 'hour')} ago`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${plural(d, 'day')} ago`;
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };

  setHtml(slot, html`
    <div class="reload-prompt">
      <div class="reload-prompt-text">
        <strong>Reload last dataset</strong>
        ${meta.name}
        <span class="when">· loaded ${ago(meta.loadedAt)} · ${meta.sizeKb.toLocaleString()} KB</span>
      </div>
      <button type="button" class="btn btn-primary" id="reloadCachedBtn">Reload</button>
      <button type="button" class="btn btn-ghost btn-danger" id="forgetCachedBtn" title="Remove the cached dataset from this browser">Forget</button>
    </div>
  `);
  /** @type {HTMLElement} */ (document.getElementById('reloadCachedBtn')).addEventListener('click', () => {
    loadCachedCsv();
  });
  /** @type {HTMLElement} */ (document.getElementById('forgetCachedBtn')).addEventListener('click', () => {
    clearCachedCsv();
    slot.innerHTML = '';
  });
})();

