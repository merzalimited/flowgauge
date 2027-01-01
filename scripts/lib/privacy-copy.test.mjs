import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

process.env.TZ = 'Europe/London';

// The privacy and security disclosure sentences in the published documents, pinned word for word. What the app's
// own privacy surfaces render is checked in tests/desktop-privacy-copy.spec.ts.

const read = (name) => readFileSync(resolve('docs', name), 'utf8').replace(/\s+/g, ' ');
const contains = (text, sentence) => assert.ok(text.includes(sentence), `missing sentence: ${sentence}`);
const lacks = (text, sentence) => assert.ok(!text.includes(sentence), `sentence that must be absent: ${sentence}`);

test('docs/PRIVACY.md carries the GitHub connection section and the revoke pointer', () => {
  const privacy = read('PRIVACY.md');
  contains(privacy, '## The GitHub connection (desktop app)');
  contains(privacy, 'Device OAuth on `github.com`, account check on `api.github.com`');
  contains(privacy, 'Never in files, state, browser storage, Snapshots, logs, or exports');
  contains(privacy, 'Renewal credential in OS `secure credential store`; 8-hour access token in memory');
  contains(privacy, 'Storage failure = session-only with panel warning.');
  contains(privacy, 'revoke upstream in `GitHub Settings → Applications → Authorized GitHub Apps`');
  lacks(privacy, 'GitHub expires it after eight hours');
  contains(privacy, 'Saved sign-ins auto-check/renew at startup and in background when ≤30 min remain');
  contains(privacy, 'an empty `github-restore-blocked` file (no account/token) blocks restore and retries removal each start; if writing it fails too, the panel offers **Retry** (until it succeeds, sign-in may restore next start).');
  lacks(privacy, 'so a later version can read a GitHub Project');
  contains(privacy, 'label add/remove events (incl. removed/non-blocking: event ID, add/remove, time, label ID/name)');
  contains(privacy, 'Event actors; non-Project/removed issues');
  contains(privacy, 'Your Jira data is never transmitted.');
  contains(privacy, 'install grants (Checks, Actions, Commit statuses, Deployments)');
  contains(privacy, 'withholding logins so owners can grant permissions');
  contains(privacy, 'read-only: Projects, repos, PRs, CI, deployments; no Flowgauge server');
});

test('docs/PRIVACY.md discloses the saved CI verdicts, what they hold and what clears them', () => {
  const privacy = read('PRIVACY.md');
  contains(privacy, '`desktop.sqlite3` (created with user-only perms on macOS/Linux) stores GitHub login, withholding logins (Checks/Actions/Commit statuses), and per merged PR: GitHub ID, merge time, verdict, and no-checks first-read time + ≥24h confirmation flag.');
  contains(privacy, 'Verdicts save immediately (partial loads keep them), no-checks PRs re-check until a ≥24h read agrees, and entries accumulate across Projects/repos.');
  contains(privacy, '**Disconnect** and signing in under another login try to clear it; quitting/expiry keeps it.');
  contains(privacy, '**Disconnect** (connect card or top GitHub chip) forgets the token and tries to clear CI cache, offline copies, remembered selections, and Usage PR lists');
});

test('docs/PRIVACY.md discloses the saved Usage pull request list, what it holds and what deletes it', () => {
  const privacy = read('PRIVACY.md');
  contains(privacy, '`desktop.sqlite3` (created with user-only perms on macOS/Linux)');
  contains(privacy, 'Later loads show the saved list marked updating once GitHub confirms access via the same installation, fetching changes only when that list can be brought up to date (otherwise, or ≥24h after the last one, a full refresh); lost access hides it while reachable without deleting it.');
  contains(privacy, 'Opening Usage while disconnected shows the chosen repository\'s saved list the same way, read from this device with no GitHub request.');
  contains(privacy, 'Automatic refresh on opening Usage stays off until you turn it on once, and makes the same reads.');
  contains(privacy, 'Shown unconfirmed, marked offline with saved login, when unreachable or disconnected — except after **Disconnect** or startup renew/accept refusal until next start with no unfinished **Disconnect** (still shows after read/Check-sign-in revoked refusal, so pre-revocation lists or lists **Disconnect** failed to delete — with notice — show after restart).');
  contains(privacy, 'Reads granted repos, repo metadata (ID, name, installation, private/archived/Issues flags, default branch, read/change/full-read times), and PRs (ID, number, title, state, draft, opened/closed/merged dates, head branch, head repo ID/name) — never usage, tokens, or costs.');
  contains(privacy, 'Signed in, another login\'s list never shows. Unparseable lists replace on next save; a busy or unreadable database is reported and kept (neither shown).');
  contains(privacy, 'Signing in under another login tries to clear the list and says so if it cannot; quitting/expiry keeps it.');
});

// The published privacy page mirrors the modal: the desktop section names the coach conversation
// and what leaves, tool results included, and the web promise ("Your Jira data is never
// transmitted.") stands untouched.
test('docs/PRIVACY.md carries the coach conversation section and keeps the web promise', () => {
  const privacy = read('PRIVACY.md');
  contains(privacy, '## Coach conversation (desktop app, optional)');
  contains(privacy, 'mentioned labels, statuses, issue types, causes');
  contains(privacy, 'item keys, titles, issue types, statuses, assignee names, project keys, labels, dates, day figures, ages, blocked flag, and for one item its export description (≤4,000 chars) — never raw export rows, capped at 20 items/list');
  contains(privacy, 'Refuses web search/fetch tools');
  contains(privacy, 'Replies show `Computed:` figures and label model-stated figures absent from conversation inputs (sent findings, tool results, cards/guides, current question)');
  contains(privacy, 'Coach-chosen inputs (forecast horizon, item count, search text, calculator inputs) are not treated as given and are labelled unless given elsewhere');
  contains(privacy, 'Exception: a coach-chosen period start/end date written in full (`2026-08-31`) is unlabelled');
  contains(privacy, 'trade-off: a fabricated claim reusing that date (`"delivered on 2026-08-31"`) is also unlabelled.');
  contains(privacy, 'Calculator outputs count as computed even from invented inputs');
  contains(privacy, 'Digits inside standalone keys/dates (`1901` from `PROJ-1901`, `15` from `2026-08-15`, bare `2026`) are labelled');
  contains(privacy, 'digits in joined keys inside titles/descriptions (`PROJ-1901/PROJ-1902`) still count as figures.');
  contains(privacy, 'Figures computed before filter/date-range changes are marked possibly out of date when repeated (other settings like forecast sampling window are not).');
  contains(privacy, 'Unchecked: counts ≤10 (`"three findings"`), standalone keys on the loaded board (`PROJ-1901`), and verbatim keys/dates from given material.');
  contains(privacy, 'Checked: shortened keys (`#412`), word-joined keys (`PROJ-1901-related`), and numbers from earlier questions.');
  lacks(privacy, 'still counts after you change the filters');
  lacks(privacy, 'with their inputs and results');
  contains(privacy, 'Direct to Anthropic, OpenAI, or typed endpoint (Ollama, LM Studio, OpenRouter)');
  contains(privacy, '`http` only for loopback `localhost`, `127.x`, `[::1]`, never proxied');
  contains(privacy, 'cannot stop a model/gateway browsing on its own');
  lacks(privacy, 'to Anthropic, under your key');
  lacks(privacy, 'charged by Anthropic');
  contains(privacy, 'Your Jira data is never transmitted.');
  contains(privacy, 'the hosted web app has no AI feature at all');
  contains(privacy, 'Optional desktop-only Coach tab chat; nothing from your board leaves until you start a conversation. Before that, only **Connect** (checks the provider or server you chose, with your key if you gave one) and **Find models** (asks a Local server for its model list, with no key and no board data) send a request, each only when pressed; the hosted web app has no AI feature at all.');
  contains(privacy, '| Local model discovery | A request for the model list, with no key and no board data, only on **Find models** | Nothing | To the Local server on this computer only |');
  contains(privacy, '- **Local servers (Ollama, LM Studio):** **Local** accepts only `localhost`, `127.x` or `[::1]`, `https` included. It sends coach cards for the fired findings only, and a guide only when the coach looks it up. A local server can pass a conversation on, as Ollama does for its cloud models, and then your data leaves this computer.');
  lacks(privacy, 'nothing leaves unless started with your own key');
  const firstRun = read('DESKTOP-FIRST-RUN.md');
  contains(firstRun, 'On desktop you can also start an optional **Coach conversation** with your own model key or a model server on this computer; nothing from your board is sent unless you start one');
  lacks(firstRun, 'nothing leaves your machine unless you start one');
});

test('docs disclose transient GitHub pull request bodies and typed Snapshot evidence', () => {
  const privacy = read('PRIVACY.md');
  const desktop = read('desktop-shell.md');
  contains(privacy, 'Closing PR bodies (`Review:` line)');
  contains(privacy, 'Bodies/titles (may hold personal content) reduced in Rust; never saved, shown, or passed to JS');
  contains(desktop, 'bodies never cross to page JavaScript or enter a Snapshot');
});

test('docs/PRIVACY.md discloses the telemetry listener and spool', () => {
  const privacy = read('PRIVACY.md');
  contains(privacy, 'usage-telemetry.jsonl');
  contains(privacy, 'account/session IDs');
  contains(privacy, 'usage unstarted, a delete waiting for **Regenerate**, or another program took port 14318 first');
});

test('docs/PRIVACY.md and the setup guide disclose the usage store, its backup, Recording and the Delete usage data control', () => {
  const privacy = read('PRIVACY.md');
  const setup = read('LOCAL-USAGE-SETUP.md');
  contains(privacy, '(closed, Recording paused, usage unstarted, a delete waiting for **Regenerate**, or another program took port 14318 first)');
  contains(privacy, '- **Start & sources:** The first read (Claude Code, Codex & Antigravity) starts when you open the **Usage** tab with a board loaded; starting the app or loading a board before then reads nothing. Once **Delete usage data** records the delete, nothing is read and the telemetry listener stays closed until **Regenerate**, even if a file could not be removed. If the delete is refused or cannot be recorded, nothing is deleted, and reading and listening can continue. Once started, launches auto-refresh while **Recording** is **On** and no delete is waiting for **Regenerate** (');
  contains(privacy, '`usage-deleted` (empty, written by a delete; a later **Regenerate** renames it `usage-delete-ended`)');
  contains(privacy,
    "**Export filtered Turns (CSV)** writes only the Turns the current filters select, folder paths and branches included; a text cell a spreadsheet could run as a formula starts with `'` so it stays text. Both save locally, and never over Flowgauge's own usage files."
  );
  contains(setup,
    'Turn on **Pause tracking** to stop reading logs and stop the listener; saved usage stays viewable and exportable.'
  );
  contains(setup,
    "Whenever Flowgauge is not listening (closed, usage file not started, a delete waiting for **Regenerate usage file**, Recording paused, or another program took port `14318` first), whichever program holds port `14318` receives Claude Code's full telemetry export instead."
  );
  const clearing =
    "In **Usage**, open **Pricing & data**, expand **Delete usage data**, then click **Delete usage data**. It asks first, then deletes `usage.sqlite3`, `usage.sqlite3-wal`, `usage.sqlite3-shm` and `usage-telemetry.jsonl`, and no other file. It writes an empty `usage-deleted` file first, so neither starting the app nor opening Usage reads your logs, or a `usage.jsonl` you put back, until you press **Regenerate usage file**; if it cannot write that file, it deletes nothing. A successful **Regenerate usage file** renames that file to `usage-delete-ended`; while it stays and there is no usage file, only **Regenerate usage file** reads your logs or a `usage.jsonl` you put back. Removing `usage-deleted` by hand ends the wait: a usage file that stayed is refreshed at the next start while **Recording** is **On**, and with none left the next opening of Usage reads again, unless an empty `usage-delete-ended` or `usage-migrated.json` is present. A `usage-deleted` file from an earlier version also holds reading after an update, even if you pressed **Regenerate usage file** before updating; press it once more. A file it cannot remove is named and stays, with every file after it, and Flowgauge still reads no logs and opens no telemetry listener, after a restart too, until you press **Regenerate usage file**. It deletes nothing while `usage.jsonl` is present without `usage-migrated.json`, so the backup cannot be read back in later. It keeps `usage.jsonl`, the pre-upgrade backup, which can hold history whose logs are gone, and shows its path, and keeps `usage-migrated.json` so that backup is not read back in. To remove those, `usage-index.json` (no longer used) or a leftover `.tmp` copy of one of these files, close Flowgauge and remove them by hand, removing `usage-migrated.json` only together with the backup. Exports you saved elsewhere are your own files and are not touched.";
  contains(privacy, clearing);
  for (const advice of ['Delete `usage.jsonl`', 'export and delete', 'Deleting `usage.jsonl`', 'delete `usage.jsonl`']) {
    lacks(clearing, advice);
    lacks(privacy, advice);
    lacks(setup, advice);
  }
});
