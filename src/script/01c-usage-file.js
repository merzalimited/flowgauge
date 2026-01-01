// ── USAGE FILE — the user's own Claude Code and Codex token usage, desktop only ───────
// The storefront card's Usage panel, self-gated like renderGithubConnectPanel. Rust reads the
// Claude Code transcripts and Codex session logs and keeps one content-free usage file in the app
// data folder (src-tauri/src/usage/store.rs, docs/desktop-shell.md); the panel drives usage_regenerate
// and usage_export (src-tauri/src/usage/commands.rs) and shows their answers. The page reads the file
// only through usage_extent and usage_summary (src-tauri/src/usage/commands.rs), while the Usage view is open
// (01f-usage-view.js), and keeps nothing from it: localStorage holds the three
// plain setting strings below and nothing a command returned. Every value Rust hands back reaches the
// DOM through textContent.

const USAGE_CLAUDE_DIR_KEY = 'flowgauge.usageClaudeDir';
const USAGE_CODEX_DIR_KEY = 'flowgauge.usageCodexDir';
const USAGE_DISPLAY_NAME_KEY = 'flowgauge.usageDisplayName';
// A build whose Rust side lacks the usage commands answers null (the test stubs do the same).
const USAGE_UNAVAILABLE = 'Usage file unavailable in this build.';
const USAGE_MARKER_UNWRITTEN = 'Your usage history moved into the new usage file, but Flowgauge could not record that it did. It tries again each time it starts; if this stays, move any usage-migrated.json.tmp out of the app data folder.';
const USAGE_NOT_STARTED_LINE = 'Usage file: not started. Nothing is read until you press Regenerate.';
const USAGE_RECORDING_NOTES = {
  on: 'Flowgauge reads new turns each time it starts and when you press Regenerate.',
  paused: 'Paused: Flowgauge reads no logs and does not listen on port 14318. Your saved usage stays viewable and exportable.',
};

/** @param {string} key */
function usageSetting(key) {
  try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
}

// The sentence for each failure the usage_* commands send (src-tauri/src/usage/failure.rs), as the
// `{kinds, floor}` table liveFailureText reads. The folders kind carries the two folders it looked in
// (sent only when neither exists) and the io kind the io::ErrorKind name; a sentence that quotes
// context is a function that validates it and falls back to `floor`. `folderField` says where the
// folder fields are from the surface showing the remedy. `io` is the one sentence a read and a
// regenerate word differently.
const USAGE_IO_KIND_RE = /^[A-Za-z]+$/;
const USAGE_CHECK_RE = /^[a-z-]+$/;
// The four files usage_delete removes (src-tauri/src/usage/delete.rs): the only names the page accepts back.
const USAGE_DELETE_FILES = ['usage.sqlite3', 'usage.sqlite3-wal', 'usage.sqlite3-shm', 'usage-telemetry.jsonl'];
const USAGE_DELETE_LISTENER_NOTE = 'The telemetry listener is closed now. A successful Regenerate, setting Recording to On, or restarting Flowgauge with Recording On opens it again.';
const USAGE_DELETE_PARTIAL_LINE = 'Usage file: partly deleted. Delete usage data again to remove the rest.';
/** @param {unknown} name */
const usageDeleteFileKnown = (name) => typeof name === 'string' && USAGE_DELETE_FILES.includes(name);
/** @param {unknown} removed */
const usageDeleteRemovedKnown = (removed) => Array.isArray(removed) && removed.every(usageDeleteFileKnown) && new Set(removed).size === removed.length;
/** @param {LiveFailure} failure */
const usageDeleteFailedFileKept = (failure) => !/** @type {string[]} */ (failure.removed).includes(/** @type {string} */ (failure.file));
/** @param {unknown} backup */
const usageDeleteBackupValid = (backup) => {
  const { state: kind, path } = /** @type {{state?: unknown, path?: unknown}} */ (backup ?? {});
  return kind === 'missing' || ((kind === 'kept' || kind === 'unconfirmed') && typeof path === 'string' && path !== '');
};
/** @param {LiveFailure} failure */
const usageDeleteFailedValid = (failure) => usageDeleteFileKnown(failure.file) && usageDeleteRemovedKnown(failure.removed) && usageDeleteFailedFileKept(failure)
  && typeof failure.error === 'string' && USAGE_IO_KIND_RE.test(failure.error);
/** @param {LiveFailure} failure */
function usageDeleteFailedText(failure) {
  const removed = /** @type {string[]} */ (failure.removed);
  const before = removed.length ? `Deleted before it: ${removed.join(', ')}.` : 'Nothing was deleted.';
  if (failure.error === 'NotAFile') return `${failure.file} is not a plain file, so Flowgauge left it alone. ${before} Move it out of the app data folder, then try again. ${USAGE_DELETE_LISTENER_NOTE}`;
  return `Couldn’t delete ${failure.file} (${failure.error}), so it is still on this computer. ${before} Close any program using the app data folder, then try again. ${USAGE_DELETE_LISTENER_NOTE}`;
}
/** @param {unknown} failure @returns {failure is {claude: string, codex: string, antigravity: string}} */
const usageFoldersNamed = (failure) => ['claude', 'codex', 'antigravity'].every((key) => typeof /** @type {LiveFailure} */ (failure)[key] === 'string');
/** @param {LiveFailure} failure */
const usageSchemaNamed = (failure) => Number.isInteger(failure.schema) && /** @type {number} */ (failure.schema) >= 0;
/** @param {string} folderField @param {(error: string) => string} io @param {string} floor */
function usageWording(folderField, io, floor) {
  /** @param {(failure: LiveFailure) => boolean} valid @param {(failure: LiveFailure) => string} say */
  const checked = (valid, say) => (/** @type {LiveFailure} */ failure) => (valid(failure) ? say(failure) : floor);
  return {
    kinds: new Map(/** @type {LiveWordingEntries} */ ([
      ['usage-folders-missing', checked(
        usageFoldersNamed,
        (f) => `No Claude Code folder at ${f.claude}, no Codex folder at ${f.codex} and no Antigravity folder at ${f.antigravity}. Type the folder that holds your Claude Code projects or your Codex sessions ${folderField}, or use Claude Code, Codex or Antigravity once so its folder exists, then Regenerate.`)],
      ['usage-file-corrupt', 'The old usage file could not be read, so nothing was changed. Move usage.jsonl out of the app data folder to keep it, then press Regenerate usage file.'],
      ['usage-file-schema', checked(usageSchemaNamed, () => 'The old usage file was written by a newer Flowgauge. Update Flowgauge, then press Regenerate usage file.')],
      ['usage-store-corrupt', 'The usage file could not be read, so nothing was changed. Close Flowgauge, move usage.sqlite3 and its -wal and -shm files out of the app data folder, then press Regenerate usage file to rebuild from the logs still on disk.'],
      ['usage-store-schema', checked(usageSchemaNamed, () => 'The usage file was written by a newer Flowgauge. Update Flowgauge to read it.')],
      ['usage-migration-mismatch', checked((f) => typeof f.check === 'string' && USAGE_CHECK_RE.test(f.check), (f) => `Moving your usage history into the new usage file did not check out (${f.check}), so nothing was changed and usage.jsonl is untouched. Press Regenerate usage file to try again.`)],
      ['usage-delete-failed', checked(usageDeleteFailedValid, usageDeleteFailedText)],
      ['usage-migration-pending', 'Nothing was deleted: Flowgauge has no record that usage.jsonl was moved into the usage file, so deleting now would let a later read bring it back. If a usage-migrated.json.tmp is in the app data folder, move it out and open this view again; otherwise move usage.jsonl out of the app data folder. Then delete again.'],
      ['export-target-reserved', 'That file belongs to Flowgauge. Choose another name or folder for the export.'],
      ['nothing-selected', 'No Turns match the current filters, so nothing was exported. Widen the range or filters, then export again.'],
      ['recording-paused', 'Recording is paused. Set Recording to On to read new usage.'],
      ['busy', 'A usage run is already in progress. Wait for it to finish, then try again.'],
      ['no-usage-file', 'There is no usage file yet. Regenerate it first.'],
      ['io', checked((f) => typeof f.error === 'string' && USAGE_IO_KIND_RE.test(f.error), (f) => io(/** @type {string} */ (f.error)))],
    ])),
    floor,
  };
}

function usageErrorWording(folderField = 'above') {
  return usageWording(folderField, (error) => `Flowgauge couldn’t read or write a file (${error}). Check that the folders are readable and try again.`, 'Flowgauge couldn’t update the usage file. Try again.');
}

// A read's own wording: usageErrorWording's io copy names a regenerate's reads and writes, and a
// read only reads the usage file in the app's data folder.
function usageReadWording(folderField = 'above') {
  return usageWording(folderField, (error) => `Flowgauge couldn’t read the usage file (${error}). Check that the app’s data folder is readable, then try again.`, 'Flowgauge couldn’t read the usage file. Try again.');
}

// usage_delete's own wording: its io copy names the delete, and its floor never says deleted.
function usageDeleteWording() {
  return usageWording('above', (error) => `Flowgauge couldn’t delete the usage data (${error}). Some of it may still be on this computer. Try again.`, 'Flowgauge couldn’t confirm the usage data was deleted. Some of it may still be on this computer. Try again.');
}

/** @param {unknown} failure */
function usageFriendlyError(failure, folderField = 'above') {
  return liveFailureText(usageErrorWording(folderField), failure);
}

/** @param {string} msg @param {boolean} isError */
function usageSetStatus(msg, isError) {
  const el = /** @type {HTMLElement} */ (document.getElementById('usageFileStatus'));
  el.textContent = msg;
  el.classList.toggle('live-connect-error', isError);
}

// One source's folder line: the folder read, or the folder looked in when it did not exist.
/** @param {string} id @param {string} source @param {string} folder @param {boolean} found @param {string} [note] */
function usageSetFolderLine(id, source, folder, found, note = '') {
  /** @type {HTMLElement} */ (document.getElementById('usageFolderLines')).hidden = false;
  /** @type {HTMLElement} */ (document.getElementById(id)).textContent = found
    ? `${source} folder: ${folder}${note}`
    : `${source} folder: none at ${folder}; nothing read from ${source}`;
}

/** @param {UsageRunStatus} status */
function usagePaintStatus(status) {
  usageSetFolderLine('usageFolderLine', 'Claude Code', status.folder, status.claudeFound);
  usageSetFolderLine('usageCodexFolderLine', 'Codex', status.codexFolder, status.codexFound);
  const unsaved = status.antigravityWorkspaces === 'read' ? '' : `; conversation list ${status.antigravityWorkspaces === 'missing' ? 'not found' : 'could not be read'}, so Antigravity Turns without a saved folder show as Unattributed`;
  usageSetFolderLine('usageAntigravityFolderLine', 'Antigravity', status.antigravityFolder, status.antigravityFound, unsaved);
  const lastRun = new Date(status.lastRun).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  /** @type {HTMLElement} */ (document.getElementById('usageFileLine')).textContent = `Usage file: ${status.rows} turns, ${status.unattributed} without a repository; ${status.skipped} unreadable lines skipped, ${status.unkeyed} not matched to a turn. Last run ${lastRun}.`;
}

/** @param {number} [skipped] */
function usageAllowanceSkippedMessage(skipped = 0) {
  if (!(skipped > 0)) return '';
  return skipped === 1
    ? '1 weekly allowance reading skipped because its value could not be read.'
    : `${skipped} weekly allowance readings skipped because their values could not be read.`;
}

// `onlyIfStarted` is launch's run: Rust reads nothing until the person has pressed Regenerate once
// and answers `not-started` until then, and `recording-paused` while Recording is Paused; both are
// idle states, not failures. So launch shows no
// progress text, which would claim a read that may not happen. Export is disabled for the run too:
// Rust answers `busy` to an export while a regenerate holds the lock. The panel is painted either
// way; the answer is also returned for the Usage view: { status }, { unavailable: true } or
// { error: failure }, the rejection as the command sent it.
/** @param {boolean} onlyIfStarted @returns {Promise<{status: UsageRunStatus} | {unavailable: true} | {error: unknown}>} */
async function usageRegenerate(onlyIfStarted) {
  const buttons = /** @type {HTMLButtonElement[]} */ ([document.getElementById('usageRegenerateBtn'), document.getElementById('usageExportBtn')]);
  const claudeDir = /** @type {HTMLInputElement} */ (document.getElementById('usageClaudeDir')).value.trim() || null;
  const codexDir = /** @type {HTMLInputElement} */ (document.getElementById('usageCodexDir')).value.trim() || null;
  const displayName = /** @type {HTMLInputElement} */ (document.getElementById('usageDisplayName')).value.trim() || null;
  for (const b of buttons) b.disabled = true;
  if (!onlyIfStarted) usageSetStatus('Regenerating the usage file…', false);
  try {
    const status = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_regenerate', { claudeDir, codexDir, displayName, onlyIfStarted });
    if (status == null) {
      /** @type {HTMLElement} */ (document.getElementById('usageFileLine')).textContent = USAGE_UNAVAILABLE;
      usageSetStatus('', false);
      return { unavailable: true };
    }
    usagePaintStatus(status);
    usageSetStatus([status.migrationMarker === 'unwritten' ? USAGE_MARKER_UNWRITTEN : '', usageAllowanceSkippedMessage(status.allowanceSkipped)].filter(Boolean).join(' '), false);
    return { status };
  } catch (/** @type {unknown} */ failure) {
    // A Usage view waiting on a refresh learns here that it failed; the idle answers and `busy` do not say so.
    const kind = /** @type {LiveFailure|null|undefined} */ (failure)?.kind;
    const idle = kind === 'not-started' || (onlyIfStarted && kind === 'recording-paused');
    if (!idle && kind !== 'busy') state.usage.refreshFailure = { failure };
    if (idle) {
      if (kind === 'not-started') /** @type {HTMLElement} */ (document.getElementById('usageFileLine')).textContent = USAGE_NOT_STARTED_LINE;
      usageSetStatus('', false);
    } else {
      if (/** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'usage-folders-missing' && usageFoldersNamed(failure)) {
        usageSetFolderLine('usageFolderLine', 'Claude Code', failure.claude, false);
        usageSetFolderLine('usageCodexFolderLine', 'Codex', failure.codex, false);
        usageSetFolderLine('usageAntigravityFolderLine', 'Antigravity', failure.antigravity, false);
      }
      usageSetStatus(usageFriendlyError(failure), true);
    }
    return { error: failure };
  } finally {
    for (const b of buttons) b.disabled = false;
    usageRefreshRecording();
  }
}

// The Recording control, and the Usage view's Pause tracking switch once the view exists, show the stored state, which
// Rust answers once the usage file is started. Any other answer, or a failed read, leaves both hidden; usageRefreshRecording
// paints nothing for a `busy` answer.
/** @param {unknown} recording */
function usagePaintRecording(recording) {
  const shown = recording === 'on' || recording === 'paused';
  /** @type {HTMLElement} */ (document.getElementById('usageRecording')).hidden = !shown;
  const pause = document.getElementById('usagePauseTracking');
  if (pause) pause.hidden = !shown;
  if (!shown) return;
  pause?.setAttribute('aria-checked', String(recording === 'paused'));
  for (const b of document.querySelectorAll('[data-usage-recording]')) {
    const pressed = /** @type {HTMLElement} */ (b).dataset.usageRecording === recording;
    b.setAttribute('aria-pressed', String(pressed));
    b.classList.toggle('active', pressed);
  }
  /** @type {HTMLElement} */ (document.getElementById('usageRecordingNote')).textContent = USAGE_RECORDING_NOTES[recording];
}

// Resolves true when the read answered `busy`: another usage call held the native lock, which says nothing about
// Recording, so the controls keep what they show for the caller to read again once that call settles.
/** @returns {Promise<boolean>} */
async function usageRefreshRecording() {
  if (!document.getElementById('usageRecording')) return false;
  try {
    const answer = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_recording');
    usagePaintRecording(answer?.recording);
  } catch (/** @type {unknown} */ failure) {
    if (/** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'busy') return true;
    usagePaintRecording(null);
  }
  return false;
}

// A click while a switch is in flight is ignored; the buttons stay enabled. Resolves to the failure text, for the caller to
// show beside its own control, or null.
let usageRecordingBusy = false;
/** @param {boolean} on @returns {Promise<string|null>} */
async function usageSetRecording(on) {
  if (usageRecordingBusy) return null;
  usageRecordingBusy = true;
  try {
    const answer = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_set_recording', { on });
    usagePaintRecording(answer?.recording);
    return null;
  } catch (/** @type {unknown} */ failure) {
    return usageFriendlyError(failure);
  } finally {
    usageRecordingBusy = false;
  }
}

// The status line and its error flag for a usage_export or usage_export_turns answer other than unavailable, on the
// panel or in the Usage view's Data & privacy.
/** @param {{path?: unknown, cancelled?: boolean, error?: unknown}} outcome @param {string} [saved] @returns {[string, boolean]} */
function usageExportMessage(outcome, saved = 'a copy of the usage file') {
  if (outcome.path) return [`Saved ${saved} to ${outcome.path}.`, false];
  if (outcome.cancelled) return ['Export cancelled.', false];
  return [usageFriendlyError(outcome.error), true];
}

// The panel is painted, and the answer returned for the Usage view's Data & privacy: { path },
// { cancelled: true }, { error: failure } or { unavailable: true }.
async function usageExport() {
  /** @type {{path?: unknown, cancelled?: boolean, error?: unknown, unavailable?: boolean}} */
  let outcome;
  try {
    const path = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_export');
    outcome = path == null ? { unavailable: true } : { path };
  } catch (/** @type {unknown} */ failure) {
    outcome = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled' ? { cancelled: true } : { error: failure };
  }
  if (outcome.unavailable) {
    /** @type {HTMLElement} */ (document.getElementById('usageFileLine')).textContent = USAGE_UNAVAILABLE;
    usageSetStatus('', false);
  } else usageSetStatus(...usageExportMessage(outcome));
  return outcome;
}

// The Turns the Usage view's query selects, saved as CSV: the same answers as usageExport, and
// nothing is painted here.
/** @param {unknown} query */
async function usageExportTurns(query) {
  /** @type {{path?: unknown, cancelled?: boolean, error?: unknown, unavailable?: boolean}} */
  let outcome;
  try {
    const path = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_export_turns', { query });
    outcome = path == null ? { unavailable: true } : { path };
  } catch (/** @type {unknown} */ failure) {
    outcome = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled' ? { cancelled: true } : { error: failure };
  }
  return outcome;
}

// ── Delete usage data: Data & privacy at the foot of Activity & Details, a confirm step, then usage_delete once ──
let usageDeleteRunning = false;
const USAGE_DELETE_BACKUP_SENTENCES = {
  kept: (/** @type {string} */ path) => `Kept your backup at ${path}.`,
  missing: () => 'There was no usage.jsonl backup to keep.',
  unconfirmed: (/** @type {string} */ path) => `Left ${path} alone, but it is not a plain file or could not be checked, so Flowgauge cannot confirm it holds your backup.`,
};

function usageDeleteBlock() {
  return html`
    <div class="usage-delete" id="usageDelete">
      <p class="usage-view-sub" id="usageDeleteLine">Delete usage data removes the usage file and the telemetry spool from this computer. Your usage.jsonl backup stays.</p>
      <div class="usage-view-actions"><button type="button" class="btn btn-ghost" id="usageDeleteOpen">Delete usage data</button></div>
      <div id="usageDeleteStep" class="usage-delete-step" role="group" aria-labelledby="usageDeleteStepTitle" hidden>
        <p id="usageDeleteStepTitle">Delete your saved usage from this computer?</p>
        <p class="usage-view-sub">Deletes usage.sqlite3, usage.sqlite3-wal and usage.sqlite3-shm, the usage file, and usage-telemetry.jsonl, the telemetry spool, from the app data folder.</p>
        <p class="usage-view-sub">Keeps usage.jsonl, your backup from before the upgrade, because it can hold history whose logs are gone; Flowgauge shows where it is once the delete is done. Every other file, and any export you saved, is left alone.</p>
        <p class="usage-view-sub">Recording stops and the listener closes. Nothing is read again until you press Regenerate usage file, which reads the logs still on disk.</p>
        <div class="usage-view-actions">
          <button type="button" class="btn btn-ghost btn-danger" id="usageDeleteConfirm">Delete usage data</button>
          <button type="button" class="btn btn-ghost" id="usageDeleteCancel">Cancel</button>
        </div>
      </div>
      <div id="usageDeleteStatus" class="live-connect-status" role="status" aria-live="polite"></div>
    </div>`;
}

/** @param {string} id */
const usageDeleteEl = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

function usageOpenDeleteStep() {
  usageDeleteEl('usageDeleteOpen').hidden = true;
  usageDeleteEl('usageDeleteStatus').textContent = '';
  usageDeleteEl('usageDeleteStep').hidden = false;
  usageDeleteEl('usageDeleteCancel').focus();
}

// Cancel and Escape: nothing runs, so the step closes and the opener takes focus back.
function usageCancelDelete() {
  if (usageDeleteRunning) return;
  usageDeleteEl('usageDeleteStep').hidden = true;
  usageDeleteEl('usageDeleteOpen').hidden = false;
  usageDeleteEl('usageDeleteOpen').focus();
}

// Leaving the Usage tab: a step that is open and idle is put away; one whose request is running stays,
// and #usageDeleteStatus is never emptied, so a result that lands while the tab is left is read when it is next shown.
function usageResetDelete() {
  if (usageDeleteRunning) return;
  usageDeleteEl('usageDeleteStep').hidden = true;
  usageDeleteEl('usageDeleteOpen').hidden = false;
}

/** @param {boolean} busy */
function usageSetDeleteBusy(busy) {
  for (const id of ['usageDeleteConfirm', 'usageDeleteCancel']) {
    if (busy) usageDeleteEl(id).setAttribute('aria-disabled', 'true');
    else usageDeleteEl(id).removeAttribute('aria-disabled');
  }
}

/** @param {unknown} answer @returns {[string, boolean]} */
function usageDeleteOutcomeText(answer) {
  const { removed, backup } = /** @type {{removed?: unknown, backup?: {state: 'kept'|'missing'|'unconfirmed', path: string}}} */ (answer ?? {});
  if (!usageDeleteRemovedKnown(removed) || !usageDeleteBackupValid(backup)) return [liveFailureText(usageDeleteWording(), null), true];
  const done = /** @type {string[]} */ (removed).length ? `Deleted ${/** @type {string[]} */ (removed).join(', ')}.` : 'There was no usage data to delete.';
  const kept = /** @type {NonNullable<typeof backup>} */ (backup);
  return [`${done} ${USAGE_DELETE_BACKUP_SENTENCES[kept.state](kept.path)}`, false];
}

async function usageDeleteData() {
  if (usageDeleteRunning) return;
  usageDeleteRunning = true;
  // A page still on its way read the store being deleted.
  usageResetPages();
  usageSetDeleteBusy(true);
  usageDeleteEl('usageDeleteStatus').classList.remove('live-connect-error');
  usageDeleteEl('usageDeleteStatus').textContent = 'Deleting the usage data…';
  /** @type {[string, boolean]} */
  let outcome;
  let refused = false;
  try {
    const answer = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_delete');
    outcome = answer == null ? [USAGE_UNAVAILABLE, true] : usageDeleteOutcomeText(answer);
    const line = document.getElementById('usageFileLine');
    if (line && !outcome[1]) line.textContent = USAGE_NOT_STARTED_LINE;
  } catch (/** @type {unknown} */ failure) {
    refused = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'usage-migration-pending';
    outcome = [liveFailureText(usageDeleteWording(), failure), true];
    const partial = /** @type {LiveFailure|null|undefined} */ (failure);
    const line = document.getElementById('usageFileLine');
    if (line && partial?.kind === 'usage-delete-failed' && usageDeleteFailedValid(partial) && /** @type {string[]} */ (partial.removed).length) line.textContent = USAGE_DELETE_PARTIAL_LINE;
  }
  usageDeleteRunning = false;
  usageSetDeleteBusy(false);
  const inside = usageDeleteEl('usageDelete').contains(document.activeElement);
  usageDeleteEl('usageDeleteStep').hidden = true;
  usageDeleteEl('usageDeleteOpen').hidden = false;
  if (inside) usageDeleteEl('usageDeleteOpen').focus();
  usageDeleteEl('usageDeleteStatus').textContent = outcome[0];
  usageDeleteEl('usageDeleteStatus').classList.toggle('live-connect-error', outcome[1]);
  if (refused) return;
  if (state.usage.open) usageLoad();
  usageRefreshRecording();
  usageTelemetryRefresh();
}

function renderUsageFilePanel() {
  if (!IS_DESKTOP) return;                                   // web build: never inject the surface
  const host = document.getElementById('emptyState');
  if (!host || document.getElementById('usageFilePanel')) return;
  const panel = document.createElement('section');
  panel.id = 'usageFilePanel';
  panel.className = 'live-connect';
  setHtml(panel, html`
    <h3 class="connect-source-heading">${icon('bar-chart')}Your Claude Code, Codex and Antigravity usage</h3>
    <p class="live-connect-sub"><span>Flowgauge reads local Claude Code transcripts, Codex session logs and Antigravity conversation logs. The file keeps tokens, model, time, folder path, branch, repository and recorded start type. Conversation text stays out.</span> <span>The file keeps the Codex work item or Unattributed.</span> <span>Export includes Codex weekly allowance percentages, observation times and any reported reset times.</span></p>
    <p class="live-connect-sub">Folders are found automatically. Enter a folder below to use a different one.</p>
    <div class="live-project-chooser">
      <div class="usage-folder-fields">
        <div class="usage-folder-field">
          <label for="usageClaudeDir" class="live-board-label">Claude Code folder</label>
          <input id="usageClaudeDir" type="text" placeholder="~/.claude" autocomplete="off">
        </div>
        <div class="usage-folder-field">
          <label for="usageCodexDir" class="live-board-label">Codex folder</label>
          <input id="usageCodexDir" type="text" placeholder="~/.codex" autocomplete="off">
        </div>
      </div>
      <label for="usageDisplayName" class="live-board-label">Your name in the usage file (optional)</label>
      <input id="usageDisplayName" type="text" autocomplete="off">
      <div id="usageRecording" class="usage-recording" hidden>
        <span id="usageRecordingLabel" class="live-board-label">Recording</span>
        <div class="period-toggle" role="group" aria-labelledby="usageRecordingLabel">
          <button type="button" data-usage-recording="on">On</button>
          <button type="button" data-usage-recording="paused">Paused</button>
        </div>
        <span id="usageRecordingNote" class="live-connect-sub"></span>
      </div>
      <div class="github-actions usage-file-actions">
        <button type="button" id="usageRegenerateBtn" class="btn btn-primary">Regenerate usage file</button>
        <button type="button" id="usageViewOpenBtn" class="btn btn-ghost">View usage</button>
      </div>
    </div>
    <div class="github-code-box">
      <p class="live-connect-sub usage-file-line" id="usageFileLine">Usage file: not run this session.</p>
      <button type="button" id="usageExportBtn" class="btn btn-ghost btn-icon github-copy-btn" aria-label="Export usage file" title="Export usage file">${icon('download')}</button>
    </div>
    <p id="usageFolderLines" class="live-connect-sub" hidden><span id="usageFolderLine"></span><br><span id="usageCodexFolderLine"></span><br><span id="usageAntigravityFolderLine"></span></p>
    <div id="usageFileStatus" class="live-connect-status" role="status" aria-live="polite"></div>`);
  mountConnectSourcePanel(host, panel);
  for (const [id, key] of [['usageClaudeDir', USAGE_CLAUDE_DIR_KEY], ['usageCodexDir', USAGE_CODEX_DIR_KEY], ['usageDisplayName', USAGE_DISPLAY_NAME_KEY]]) {
    const input = /** @type {HTMLInputElement} */ (panel.querySelector(`#${id}`));
    input.value = usageSetting(key);
    input.addEventListener('input', () => {
      try { localStorage.setItem(key, input.value); } catch (e) { /* storage unavailable — the setting lasts this session only */ }
    });
  }
  for (const b of panel.querySelectorAll('[data-usage-recording]')) {
    b.addEventListener('click', async () => {
      const failure = await usageSetRecording(/** @type {HTMLElement} */ (b).dataset.usageRecording === 'on');
      if (failure) usageSetStatus(failure, true);
    });
  }
  /** @type {HTMLElement} */ (panel.querySelector('#usageRegenerateBtn')).addEventListener('click', () => usageRegenerate(false));
  /** @type {HTMLElement} */ (panel.querySelector('#usageExportBtn')).addEventListener('click', () => usageExport());
  /** @type {HTMLElement} */ (panel.querySelector('#usageViewOpenBtn')).addEventListener('click', () => {
    switchTab('usage');
    // Showing Usage hides the start screen this button sits on, so focus moves to the tab that now shows.
    /** @type {HTMLElement} */ (document.querySelector('#tabStrip button[data-tab="usage"]')).focus();
  });
}

// App launch brings a started usage file up to date with the stored settings. Fire-and-forget; a
// no-op on the web build, where the panel is never injected.
function usageAutoRegenerate() {
  if (!document.getElementById('usageFilePanel')) return;
  usageRegenerate(true);
}
