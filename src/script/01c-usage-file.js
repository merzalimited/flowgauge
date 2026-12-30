// ── USAGE FILE — the user's own Claude Code and Codex token usage, desktop only ───────
// Rust reads the Claude Code transcripts and Codex session logs and keeps one content-free usage file in
// the app data folder (src-tauri/src/usage/store.rs, docs/desktop-shell.md). The settings under Data &
// privacy in the Usage view (01f-usage-view.js) drive usage_regenerate and usage_export
// (src-tauri/src/usage/commands.rs) and show their answers. The page reads the file only through
// usage_extent and usage_summary (src-tauri/src/usage/commands.rs), while the Usage view is open, and
// keeps nothing from it: localStorage holds the three plain setting strings below and nothing a command
// returned. Every value Rust hands back reaches the DOM through textContent.

const USAGE_CLAUDE_DIR_KEY = 'flowgauge.usageClaudeDir';
const USAGE_CODEX_DIR_KEY = 'flowgauge.usageCodexDir';
const USAGE_DISPLAY_NAME_KEY = 'flowgauge.usageDisplayName';
const USAGE_SETTING_FIELDS = [['usageClaudeDir', USAGE_CLAUDE_DIR_KEY], ['usageCodexDir', USAGE_CODEX_DIR_KEY], ['usageDisplayName', USAGE_DISPLAY_NAME_KEY]];
// A build whose Rust side lacks the usage commands answers null (the test stubs do the same).
const USAGE_UNAVAILABLE = 'Usage file unavailable in this build.';
const USAGE_MARKER_UNWRITTEN = 'Your usage history moved into the new usage file, but Flowgauge could not record that it did. It tries again each time it starts; if this stays, move any usage-migrated.json.tmp out of the app data folder.';
const USAGE_NOT_STARTED_LINE = 'Usage file: not started.';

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
const USAGE_DELETE_LISTENER_NOTE = 'Flowgauge reads no logs and keeps the telemetry listener closed, even after a restart, until you press Regenerate usage file.';
const USAGE_DELETE_PARTIAL_LINE = 'Usage file: partly deleted. Delete usage data again to remove the rest.';
const USAGE_DELETE_IN_FORCE_LINE = 'Usage file: on hold because Delete usage data was used. Nothing new is read until you press Regenerate usage file.';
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
      ['delete-in-force', 'Nothing new is read because Delete usage data was used. Press Regenerate usage file to read new logs.'],
      ['recording-paused', 'Recording is paused. Turn off Pause tracking under Pricing & data, then Data & privacy to read new usage.'],
      ['busy', 'A usage run is already in progress. Wait for it to finish, then try again.'],
      ['no-usage-file', 'There is no usage file yet. Regenerate it first.'],
      ['usage-changed', 'The usage file kept changing while Usage was reading it. Try again.'],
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

// Shows the latest run in the Usage view's settings. The run is held in state because launch's run can answer before the
// view exists.
function usagePaintRun() {
  const button = document.getElementById('usageRegenerateBtn');
  if (!button) return;
  const { regenerating, run } = state.usage;
  if (regenerating) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
  /** @type {HTMLElement} */ (document.getElementById('usageFileLine')).textContent = run.fileLine;
  /** @type {HTMLElement} */ (document.getElementById('usageFolderLines')).hidden = !run.folderLines.length;
  for (const [i, id] of ['usageFolderLine', 'usageCodexFolderLine', 'usageAntigravityFolderLine'].entries()) {
    /** @type {HTMLElement} */ (document.getElementById(id)).textContent = run.folderLines[i] ?? '';
  }
  const status = /** @type {HTMLElement} */ (document.getElementById('usageFileStatus'));
  status.textContent = run.message;
  status.classList.toggle('live-connect-error', run.isError);
}

/** @param {Partial<UsageState['run']>} change */
function usageSetRun(change) {
  Object.assign(state.usage.run, change);
  usagePaintRun();
}

// One source's folder line: the folder read, or the folder looked in when it did not exist.
/** @param {string} source @param {string} folder @param {boolean} found @param {string} [note] */
function usageFolderLine(source, folder, found, note = '') {
  return found ? `${source} folder: ${folder}${note}` : `${source} folder: none at ${folder}; nothing read from ${source}`;
}

/** @param {UsageRunStatus} status @returns {Partial<UsageState['run']>} */
function usageStatusLines(status) {
  const unsaved = status.antigravityWorkspaces === 'read' ? '' : `; conversation list ${status.antigravityWorkspaces === 'missing' ? 'not found' : 'could not be read'}, so Antigravity Turns without a saved folder show as Unattributed`;
  const lastRun = new Date(status.lastRun).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return {
    fileLine: `Usage file: ${status.rows} turns, ${status.unattributed} without a repository; ${status.skipped} unreadable lines skipped, ${status.unkeyed} not matched to a turn. Last run ${lastRun}.`,
    folderLines: [
      usageFolderLine('Claude Code', status.folder, status.claudeFound),
      usageFolderLine('Codex', status.codexFolder, status.codexFound),
      usageFolderLine('Antigravity', status.antigravityFolder, status.antigravityFound, unsaved),
    ],
  };
}

/** @param {number} [skipped] */
function usageAllowanceSkippedMessage(skipped = 0) {
  if (!(skipped > 0)) return '';
  return skipped === 1
    ? '1 weekly allowance reading skipped because its value could not be read.'
    : `${skipped} weekly allowance readings skipped because their values could not be read.`;
}

// `launch` is app launch's run, `open` the reader opening Usage onto no usage file, and `press` the person's
// Regenerate. Rust answers `not-started`, reading nothing, to `launch` while no usage file exists and to `open`
// after a delete, `delete-in-force` to both while a delete is waiting for `press` and a usage file survived it, and
// `recording-paused` while Recording is Paused; `not-started`, `delete-in-force` and a paused launch are idle
// states, not failures. So launch shows no progress text, which would claim a read that may not happen. The run is
// recorded for the settings either way; the answer is also returned for the Usage view: { status }, { unavailable:
// true } or { error: failure }, the rejection as the command sent it.
/** @param {'launch'|'open'|'press'} trigger @returns {Promise<{status: UsageRunStatus} | {unavailable: true} | {error: unknown}>} */
async function usageRegenerate(trigger) {
  // The fields hold what was typed even where storage refused it; before the view exists only the stored settings do.
  const [claudeDir, codexDir, displayName] = USAGE_SETTING_FIELDS.map(([id, key]) =>
    (/** @type {HTMLInputElement|null} */ (document.getElementById(id))?.value ?? usageSetting(key)).trim() || null);
  Object.assign(state.usage, { regenerating: true, refreshFailure: null });
  usageSetRun(trigger !== 'launch' ? { message: 'Regenerating the usage file…', isError: false } : {});
  try {
    const status = await /** @type {TauriInvoke} */ (tauriInvoke())('usage_regenerate', { claudeDir, codexDir, displayName, trigger });
    if (status == null) {
      usageSetRun({ fileLine: USAGE_UNAVAILABLE, message: '', isError: false });
      return { unavailable: true };
    }
    const message = [status.migrationMarker === 'unwritten' ? USAGE_MARKER_UNWRITTEN : '', usageAllowanceSkippedMessage(status.allowanceSkipped)].filter(Boolean).join(' ');
    usageSetRun({ ...usageStatusLines(status), message, isError: false });
    return { status };
  } catch (/** @type {unknown} */ failure) {
    // A Usage view waiting on this run, or opened after it, learns here that it failed; the idle answers and `busy` do not
    // say so. An `open` run's failure belongs to its own opening, which gets it from usageFirstRead.
    const kind = /** @type {LiveFailure|null|undefined} */ (failure)?.kind;
    const idle = kind === 'not-started' || kind === 'delete-in-force' || (trigger === 'launch' && kind === 'recording-paused');
    if (!idle && kind !== 'busy' && trigger !== 'open') state.usage.refreshFailure = { failure };
    if (idle) {
      const fileLine = kind === 'not-started' ? USAGE_NOT_STARTED_LINE : kind === 'delete-in-force' ? USAGE_DELETE_IN_FORCE_LINE : undefined;
      usageSetRun({ ...(fileLine ? { fileLine } : {}), message: '', isError: false });
    } else {
      const folderLines = kind === 'usage-folders-missing' && usageFoldersNamed(failure)
        ? [usageFolderLine('Claude Code', failure.claude, false), usageFolderLine('Codex', failure.codex, false), usageFolderLine('Antigravity', failure.antigravity, false)]
        : state.usage.run.folderLines;
      usageSetRun({ folderLines, message: usageFriendlyError(failure), isError: true });
    }
    return { error: failure };
  } finally {
    state.usage.regenerating = false;
    usagePaintRun();
    usageRefreshRecording();
  }
}

// The Pause tracking switch shows the stored state, which Rust answers once the usage file is started. Any other answer,
// or a failed read, hides it.
/** @param {unknown} recording */
function usagePaintRecording(recording) {
  const pause = /** @type {HTMLElement} */ (document.getElementById('usagePauseTracking'));
  pause.hidden = recording !== 'on' && recording !== 'paused';
  pause.setAttribute('aria-checked', String(recording === 'paused'));
}

// `busy` says another usage call held the native lock, nothing about Recording, so the switch keeps what it shows and
// the read is asked again while Usage is open, for at most USAGE_WAIT_POLLS pauses. Only the latest call paints.
let usageRecordingSeq = 0;
async function usageRefreshRecording() {
  if (!document.getElementById('usagePauseTracking')) return;
  const seq = ++usageRecordingSeq;
  for (let polls = 0; ; polls++) {
    let recording = null;
    let busy = false;
    try {
      recording = (await /** @type {TauriInvoke} */ (tauriInvoke())('usage_recording'))?.recording;
    } catch (/** @type {unknown} */ failure) {
      busy = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'busy';
    }
    if (seq !== usageRecordingSeq) return;
    if (!busy) return usagePaintRecording(recording);
    if (polls === USAGE_WAIT_POLLS) return;
    await new Promise((resolve) => setTimeout(resolve, USAGE_WAIT_POLL_MS));
    if (seq !== usageRecordingSeq || !state.usage.open) return;
  }
}

// A click while a switch is in flight is ignored; the switch stays enabled. Resolves to the failure text, for the caller to
// show, or null.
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

// The status line and its error flag for a usage_export or usage_export_turns answer.
/** @param {UsageExportOutcome} outcome @param {string} [saved] @returns {[string, boolean]} */
function usageExportMessage(outcome, saved = 'a copy of the usage file') {
  if (outcome.unavailable) return [USAGE_UNAVAILABLE, true];
  if (outcome.path) return [`Saved ${saved} to ${outcome.path}.`, false];
  if (outcome.cancelled) return ['Export cancelled.', false];
  return [usageFriendlyError(outcome.error), true];
}

/** @typedef {{path?: unknown, cancelled?: boolean, error?: unknown, unavailable?: boolean}} UsageExportOutcome */

/** @param {() => Promise<unknown>} ask @returns {Promise<UsageExportOutcome>} */
async function usageExportOutcome(ask) {
  try {
    const path = await ask();
    return path == null ? { unavailable: true } : { path };
  } catch (/** @type {unknown} */ failure) {
    return /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'cancelled' ? { cancelled: true } : { error: failure };
  }
}

const usageExport = () => usageExportOutcome(() => /** @type {TauriInvoke} */ (tauriInvoke())('usage_export'));

// The Turns the Usage view's query selects, saved as CSV while the store is still at the figures' `revision`.
/** @param {unknown} query @param {number} revision */
const usageExportTurns = (query, revision) => usageExportOutcome(() => /** @type {TauriInvoke} */ (tauriInvoke())('usage_export_turns', { query, revision }));

// ── Delete usage data: Pricing & data, a confirm step, then usage_delete once ──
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
        <p class="usage-view-sub">Recording stops and the listener closes. Flowgauge keeps an empty usage-deleted file so that nothing is read again until you press Regenerate usage file, which reads the logs still on disk.</p>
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
    if (!outcome[1]) usageSetRun({ fileLine: USAGE_NOT_STARTED_LINE });
  } catch (/** @type {unknown} */ failure) {
    refused = /** @type {LiveFailure|null|undefined} */ (failure)?.kind === 'usage-migration-pending';
    outcome = [liveFailureText(usageDeleteWording(), failure), true];
    const partial = /** @type {LiveFailure|null|undefined} */ (failure);
    if (partial?.kind === 'usage-delete-failed' && usageDeleteFailedValid(partial) && /** @type {string[]} */ (partial.removed).length) usageSetRun({ fileLine: USAGE_DELETE_PARTIAL_LINE });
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
  // The read below must not take the store just deleted for one never started.
  state.usage.firstRead = 'asked';
  if (state.usage.open) usageLoad();
  usageRefreshRecording();
  usageTelemetryRefresh();
}

function usageSettingsBlock() {
  return html`
    <div class="live-project-chooser" id="usageSettings">
      <p class="live-connect-sub"><span>Flowgauge reads local Claude Code transcripts, Codex session logs and Antigravity conversation logs. The file keeps tokens, model, time, folder path, branch, repository and recorded start type. Conversation text stays out.</span> <span>The file keeps the Codex work item or Unattributed.</span> <span>Export includes Codex weekly allowance percentages, observation times and any reported reset times.</span></p>
      <p class="live-connect-sub">Folders are found automatically. Enter a folder below to use a different one.</p>
      <div class="usage-folder-fields">
        <div class="usage-folder-field">
          <label for="usageClaudeDir" class="live-board-label">Claude Code folder</label>
          <input id="usageClaudeDir" type="text" placeholder="~/.claude" autocomplete="off">
        </div>
        <div class="usage-folder-field">
          <label for="usageCodexDir" class="live-board-label">Codex folder</label>
          <input id="usageCodexDir" type="text" placeholder="~/.codex" autocomplete="off">
        </div>
        <div class="usage-folder-field">
          <label for="usageDisplayName" class="live-board-label">Your name in the usage file (optional)</label>
          <input id="usageDisplayName" type="text" autocomplete="off">
        </div>
      </div>
      <div class="usage-view-actions">
        <button type="button" class="btn btn-ghost" id="usageRegenerateBtn">Regenerate usage file</button>
        <button type="button" class="btn btn-ghost" id="usagePauseTracking" role="switch" aria-checked="false" hidden>Pause tracking</button>
      </div>
      <p class="live-connect-sub" id="usageFileLine"></p>
      <p class="usage-view-source" id="usageFolderLines" hidden><span id="usageFolderLine"></span><br><span id="usageCodexFolderLine"></span><br><span id="usageAntigravityFolderLine"></span></p>
      <div class="live-connect-status" id="usageFileStatus"></div>
    </div>`;
}

/** @param {HTMLElement} section */
function wireUsageSettings(section) {
  for (const [id, key] of USAGE_SETTING_FIELDS) {
    const input = /** @type {HTMLInputElement} */ (section.querySelector(`#${id}`));
    input.value = usageSetting(key);
    input.addEventListener('input', () => {
      try { localStorage.setItem(key, input.value); } catch (e) { /* storage unavailable — the setting lasts this session only */ }
    });
  }
  /** @type {HTMLElement} */ (section.querySelector('#usageRegenerateBtn')).addEventListener('click', () => {
    if (state.usage.regenerating) return;
    // Figures already shown keep their sub-view; a first set opens on Activity & Details.
    if (!usageFiguresShown()) state.usage.subview = 'activity';
    usageViewRegenerate();
  });
  // The switch is on while Recording is paused.
  const pause = /** @type {HTMLElement} */ (section.querySelector('#usagePauseTracking'));
  pause.addEventListener('click', async () => {
    const failure = await usageSetRecording(pause.getAttribute('aria-checked') === 'true');
    usageSetDataStatus(failure ?? '', failure !== null);
  });
}

// App launch brings a started usage file up to date with the stored settings. Fire-and-forget.
function usageAutoRegenerate() {
  if (IS_DESKTOP) usageRegenerate('launch').then(usageRunEnded);
}
