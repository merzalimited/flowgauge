// Snapshot panel, storage estimates and desktop setup.

// Storage usage indicator. Prefers navigator.storage.estimate() — gives real
// IndexedDB + cache + service-worker numbers in actual bytes/quota. Falls back
// to summing the sizeKb on our meta records (with a sentinel quota) if the
// browser doesn't expose the Storage API (Safari < 15.4, some embedded WebViews).
async function estimateStorageUsage() {
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      const usedBytes = est.usage || 0;
      const capBytes = est.quota || 0;
      const pct = capBytes > 0 ? Math.min(100, Math.round((usedBytes / capBytes) * 100)) : 0;
      return { usedBytes, capBytes, pct, supported: true };
    }
  } catch (e) { /* fall through */ }
  try {
    const list = /** @type {CapturedSnapshotMeta[]} */ (await listSnapshots());
    const usedBytes = list.reduce((sum, e) => sum + (e.sizeKb || 0) * 1024, 0);
    return { usedBytes, capBytes: 0, pct: 0, supported: false };
  } catch (e) {
    return { usedBytes: 0, capBytes: 0, pct: 0, supported: false };
  }
}

/** @param {number} bytes */
function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '0 B';
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return bytes + ' B';
}

// Monotonic render token. renderSnapshotList is async (it awaits listSnapshots)
// and several call sites fire it WITHOUT awaiting (openSnapshotPanel, the one-shot
// migration), so multiple invocations can be in flight at once. Under load a stale
// one can still be parked at its listSnapshots() await when a newer render — or a
// user interaction like an open inline-rename input — has already rebuilt the list;
// letting the stale one resume would rewrite listEl.innerHTML and detach the live
// input. Each call captures its token; only the latest may touch the DOM.
const snapshotListRender = { token: 0 };

async function renderSnapshotList() {
  const myToken = ++snapshotListRender.token;
  const list = /** @type {CapturedSnapshotMeta[]} */ (await listSnapshots());
  // A newer renderSnapshotList started while we awaited the (async) list read — it
  // owns the DOM now. Bail before writing so we can't clobber its output or a live
  // inline-rename input the user opened between the two renders.
  if (myToken !== snapshotListRender.token) return;
  const btn = document.getElementById('snapshotBtn');
  const count = /** @type {HTMLElement} */ (document.getElementById('snapshotCount'));
  const listEl = document.getElementById('snapshotList');
  const quotaEl = document.getElementById('snapshotQuota');
  if (!btn || !listEl) return;

  if (list.length > 0) {
    count.textContent = String(list.length);
    count.style.display = '';
  } else {
    count.style.display = 'none';
  }

  if (list.length === 0) {
    setHtml(listEl, html`<div class="snapshot-empty">No snapshots yet. Save the current view to start tracking changes over time.</div>`);
  } else {
    const fmtDate = (/** @type {string} */ iso) => {
      const d = new Date(iso);
      return fmtShortDate(d) + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    };
    setHtml(listEl, html`${list.map(s => html`
      <div class="snapshot-row ${state.currentSnapshotId === s.id ? 'current' : ''}" data-id="${s.id}">
        <div>
          <div class="snapshot-name">${String(s.name)}</div>
          <div class="snapshot-meta">${fmtDate(s.createdAt)} · ${(s.rowCount ?? 0).toLocaleString()} rows · ${(s.sizeKb ?? 0).toLocaleString()} KB · ${String(s.csvName)}</div>
        </div>
        <div class="snapshot-actions">
          <button class="btn btn-ghost load-btn" data-id="${s.id}" type="button">Load</button>
          <button class="btn btn-ghost rename-btn" data-id="${s.id}" type="button">Rename</button>
          <button class="btn btn-ghost btn-icon delete-btn" data-id="${s.id}" type="button" title="Delete" aria-label="Delete">${icon('close')}</button>
        </div>
      </div>
    `)}`);

    /** @type {NodeListOf<HTMLElement>} */ (listEl.querySelectorAll('.load-btn')).forEach(b => {
      b.addEventListener('click', e => { e.stopPropagation(); loadSnapshot(/** @type {string} */ (b.dataset.id)); closeSnapshotPanel(); });
    });
    // page code never calls alert/confirm/prompt. On the desktop build — the
    // only platform where this panel is reachable (IS_DESKTOP-gated below) — the
    // dialog plugin replaces alert/confirm with IPC calls the capability denies:
    // alert() rejects and confirm() returns an always-truthy Promise. Headless
    // Chromium returns null/false; `npm run lint` bans them (eslint.config.mjs).
    // Hence in-row DOM affordances, universal (no IS_DESKTOP branch — simplest,
    // and works identically on web + desktop).
    /** @type {NodeListOf<HTMLElement>} */ (listEl.querySelectorAll('.rename-btn')).forEach(b => {
      b.addEventListener('click', e => {
        e.stopPropagation();
        const entry = list.find(s => s.id === b.dataset.id);
        const row = b.closest('.snapshot-row');
        const nameEl = row?.querySelector('.snapshot-name');
        if (!nameEl) return;
        const input = document.createElement('input');
        input.className = 'snapshot-name-input';
        input.value = entry?.name || '';
        nameEl.replaceWith(input);
        input.focus();
        input.select();
        let handled = false;
        const commit = () => {
          if (handled) return;
          handled = true;
          renameSnapshot(/** @type {string} */ (b.dataset.id), input.value);
        };
        const cancel = () => {
          if (handled) return;
          handled = true;
          renderSnapshotList();
        };
        input.addEventListener('keydown', ev => {
          ev.stopPropagation();
          if (ev.key === 'Enter') commit();
          else if (ev.key === 'Escape') cancel();
        });
        input.addEventListener('click', ev => ev.stopPropagation());
        input.addEventListener('blur', cancel);
      });
    });
    /** @type {NodeListOf<HTMLElement>} */ (listEl.querySelectorAll('.delete-btn')).forEach(b => {
      b.addEventListener('click', e => {
        e.stopPropagation();
        const row = b.closest('.snapshot-row');
        const actions = row?.querySelector('.snapshot-actions');
        if (!actions) return;
        setHtml(actions, html`
          <span class="delete-confirm-label">Delete?</span>
          <button class="btn btn-ghost btn-danger delete-confirm-btn" type="button">Confirm</button>
          <button class="btn btn-ghost delete-cancel-btn" type="button">Cancel</button>
        `);
        /** @type {Element} */ (actions.querySelector('.delete-confirm-btn')).addEventListener('click', ev => {
          ev.stopPropagation();
          deleteSnapshot(/** @type {string} */ (b.dataset.id));
        });
        /** @type {Element} */ (actions.querySelector('.delete-cancel-btn')).addEventListener('click', ev => {
          ev.stopPropagation();
          renderSnapshotList();
        });
      });
    });
    /** @type {NodeListOf<HTMLElement>} */ (listEl.querySelectorAll('.snapshot-row')).forEach(r => {
      r.addEventListener('click', () => { loadSnapshot(/** @type {string} */ (r.dataset.id)); closeSnapshotPanel(); });
    });
  }

  if (quotaEl) {
    const q = await estimateStorageUsage();
    // Same stale-write guard as above: a newer render may have started (and already
    // repainted the quota line) while we awaited the storage estimate.
    if (myToken !== snapshotListRender.token) return;
    if (q.supported && q.capBytes > 0) {
      quotaEl.textContent = `App storage: ${q.pct}% used. ${formatBytes(q.usedBytes)} used of a ${formatBytes(q.capBytes)} limit. To free space, delete snapshots you no longer need.`;
      // Colour escalation: warn above 60% used, bad above 80%.
      quotaEl.style.color = q.pct > 80 ? 'var(--bad)' : (q.pct > 60 ? 'var(--warn)' : 'var(--text-faint)');
    } else {
      // No storage limit available — identify the source of the usage figure.
      quotaEl.textContent = q.supported
        ? `App storage: ${formatBytes(q.usedBytes)} used. Storage limit unavailable. To free space, delete snapshots you no longer need.`
        : `Recorded app storage: ${formatBytes(q.usedBytes)}. Storage limit unavailable. To free space, delete snapshots you no longer need.`;
      quotaEl.style.color = 'var(--text-faint)';
    }
  }
}

function openSnapshotPanel() {
  const panel = document.getElementById('snapshotPanel');
  const btn = document.getElementById('snapshotBtn');
  if (!panel || !btn) return;
  closeHeaderPopovers();     // mutually exclusive header popovers — see closeHeaderPopovers
  anchorPopoverToButton(panel, btn, 420);   // below the button, right-aligned
  panel.classList.add('open');
  setPopoverInert(panel, true);
  renderSnapshotList();
  setTimeout(() => {
    // Deferred so the open transition has begun — but NEVER steal focus the user
    // has already moved inside the panel (e.g. an open inline-rename input: a
    // late-firing steal blurs it, firing its cancel-on-blur and tearing the
    // editor down mid-edit — the full-suite-only rename flake).
    if (panel.contains(document.activeElement)) return;
    document.getElementById('snapshotName')?.focus();
  }, 50);
}

function closeSnapshotPanel() {
  const panel = document.getElementById('snapshotPanel');
  panel?.classList.remove('open');
  if (panel) setPopoverInert(panel, false, document.getElementById('snapshotBtn'));
}

// Wire up the snapshot button + close-on-outside-click. The panel itself
// stops propagation so clicks inside it don't auto-close.
function initSnapshotSystem() {
  const btn = document.getElementById('snapshotBtn');
  if (!btn) return;
  // Snapshots (persistence) are a PAID-DESKTOP capability — the free web demo is
  // session-only by design. Self-gate on the single
  // IS_DESKTOP seam, exactly like the live-connect UI: on the web build the button
  // is hidden and nothing is wired (no migration, no panel). The saveSnapshot /
  // loadSnapshot / snapshotsDB globals stay DEFINED (the suite drives them directly),
  // but no UI path reaches them, so the demo never persists a snapshot.
  if (!IS_DESKTOP) { btn.style.display = 'none'; return; }
  const panel = /** @type {HTMLElement} */ (document.getElementById('snapshotPanel'));
  const nameInput = /** @type {HTMLInputElement} */ (document.getElementById('snapshotName'));
  const saveBtn = /** @type {HTMLButtonElement} */ (document.getElementById('snapshotSaveBtn'));

  // Fire-and-forget migration. Render once it (probably) settles so any
  // migrated snapshots show up immediately in the count badge.
  migrateSnapshotsFromLocalStorageOnce().finally(() => { renderSnapshotList(); });

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) closeSnapshotPanel();
    else openSnapshotPanel();
  });
  panel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', e => {
    if (!panel.classList.contains('open')) return;
    if (!(e.target instanceof Element)) return;   // non-Element targets have no .closest()
    if (e.target.closest('.snapshot-panel') || e.target.closest('#snapshotBtn')) return;
    closeSnapshotPanel();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && panel.classList.contains('open')) closeSnapshotPanel();   // setPopoverInert restores focus to the trigger
  });
  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;
    nameInput.disabled = true;
    try {
      const ok = await saveSnapshot(nameInput.value);
      if (ok) {
        nameInput.value = '';
        // Keep panel open so the user sees the new entry land in the list.
      }
    } finally {
      saveBtn.disabled = false;
      nameInput.disabled = false;
    }
  });
  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
  });
}

