---
description: Set up local Claude Code, Codex and Antigravity usage tracking in the Flowgauge desktop app, optional telemetry recovery, and GitHub pull request matching.
---

# Set up local Claude Code, Codex and Antigravity usage

Use this guide to build a local, content-free usage file from your Claude Code transcripts, Codex session logs and Antigravity conversation logs in the Flowgauge desktop app, optionally recover exact Claude Code output counts through local telemetry, and match usage to GitHub pull requests (PRs). Conversation text is never read into the usage file, and local usage never leaves your machine.

## Starting state and prerequisites

- **Flowgauge desktop app**: Usage tracking is desktop-only. The hosted web demo shows made-up sample usage.
- **At least one local log folder**:
  - **Claude Code**: a root with a `projects` folder (checks your typed override, then `CLAUDE_CONFIG_DIR`, then `~/.claude` or `%USERPROFILE%\.claude`).
  - **Codex**: a root with `sessions` or `archived_sessions` holding `rollout-*.jsonl` logs (checks your typed override, then `CODEX_HOME`, then `~/.codex`).
  - **Antigravity**: a `brain` folder of conversations under `~/.gemini/antigravity-cli`. This path is fixed: there is no typed override or environment variable.
- **Optional — exact Claude Code output counts**: Claude Code v2.1.212 or newer and local port `127.0.0.1:14318` free for the OpenTelemetry Protocol (OTLP) HTTP JSON listener.
- **Optional — PR matching**: a read-only GitHub sign-in in the desktop app with access to the single `github.com/owner/name` repository you want to match.

## Step 1: Start the usage file

Until the usage file is started, starting the app or loading a board reads nothing. The first read starts when you open the **Usage** tab.

1. Load a board: connect Jira or GitHub, upload a Jira CSV, or load the sample data. The tabs appear once a board is loaded.
2. Open the **Usage** tab. The first time, Flowgauge reads Claude Code, Codex and Antigravity, saves the result in `usage.sqlite3`, and enables automatic incremental refreshes on every app launch while **Recording** is **On** and no delete is waiting for **Regenerate usage file**. If you already have a `usage.jsonl` from an earlier version, the first run moves its history into `usage.sqlite3` and checks the copy before using it; `usage.jsonl` is kept untouched as a backup.
3. To use other folders or add a name, open **Pricing & data** in any Usage sub-view and expand **Data & privacy**. Leave **Claude Code folder** and **Codex folder** blank for the defaults, or enter custom paths (`~` expands to your home folder). **Your name in the usage file (optional)** is written once in the file header. Then click **Regenerate usage file**. Antigravity has no folder field: Flowgauge always reads `~/.gemini/antigravity-cli`.
4. To save a copy, expand **Export usage** in **Pricing & data** and click **Export usage file (JSONL)**. It writes your usage in the `usage.jsonl` format, including Codex weekly allowance readings, anywhere on disk. **Export filtered Turns (CSV)** saves only the Turns the current filters select. Export never overwrites Flowgauge's own usage files.
5. Turn on **Pause tracking** to stop reading logs and stop the listener; saved usage stays viewable and exportable. Turn it off to resume; if a delete is still waiting for **Regenerate usage file**, click that too. The switch sits beside **Regenerate usage file** in **Data & privacy**.

## Step 2 (optional): Enable exact Claude Code output counts

Claude Code transcripts occasionally omit a final stop reason and write a placeholder output count. While the usage file is started, **Recording** is **On** and no delete is waiting for **Regenerate usage file**, Flowgauge listens on `127.0.0.1:14318` to recover exact output counts from Claude Code's OTLP log export. (Codex logs never write placeholders, so this step is for Claude Code only.)

1. In **Pricing & data**, expand **Exact output counts from Claude Code telemetry** and click **Copy the telemetry settings**. Open `~/.claude/settings.json` and add these four entries to its `"env"` object, keeping any existing keys (or add the whole `"env"` block if none exists):

```json
"env": {
  "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
  "OTEL_LOGS_EXPORTER": "otlp",
  "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:14318/v1/logs"
}
```

2. Leave `OTEL_EXPORTER_OTLP_COMPRESSION` unset; the listener accepts uncompressed `POST /v1/logs` only. If Claude Code already exports telemetry elsewhere, these settings replace that destination.
3. Restart Claude Code so the settings take effect.
4. In **Pricing & data**, check for `Listening for Claude Code on 127.0.0.1:14318` below the telemetry settings. After running Turns, expand **Data & privacy** and click **Regenerate usage file** to merge recovered counts into your usage.

> **Privacy and port 14318 warning:** Claude Code's telemetry carries more than token counts—your email, account and organization IDs, session ID, prompt/reply lengths, tool names, and (from Claude's desktop app) workspace paths, though not prompt text unless separately enabled in Claude Code. Flowgauge keeps only `requestId` and `outputTokens` in `usage-telemetry.jsonl` and discards the rest before writing to disk. Whenever Flowgauge is not listening (closed, usage file not started, a delete waiting for **Regenerate usage file**, Recording paused, or another program took port `14318` first), whichever program holds port `14318` receives Claude Code's full telemetry export instead.

## Step 3 (optional): Match usage to GitHub pull requests

1. Open **Usage**, pick a single `github.com/owner/name` repository and choose **Delivery & PRs**.
2. If you need to sign in, expand **GitHub** beside **Refresh pull requests** and connect your read-only GitHub account.
3. Click **Refresh pull requests**. If multiple installations grant access, choose the installation to read from.
4. Flowgauge reads only repository metadata and PR identities, titles, states, dates, and head repository/branch names from GitHub, caches them locally under your login, and matches turns on your device. Local usage, folder paths, branches, and token counts are never uploaded.

To narrow the view, type part of a name in **Branch**, then click a result or use the arrow keys and press **Enter**. **Escape** cancels the search. Choose **All branches** to clear the filter.

**Compare** shows the dates of the previous period for the range you picked. For a custom comparison, set **Compare start** and **Compare end** for period A. Period B is the selected range.

In **Merged Pull Requests**, search by title, number or tool and choose **Inspect**. The table includes matched Turns up to each merge, even those before the selected range. Both plots show only requests with priced usage. Open **View plotted pull requests** to pick between overlapping points.

## Where files live and how repositories are attributed

| Platform | App data folder |
|---|---|
| macOS | `~/Library/Application Support/app.flowgauge.desktop/` |
| Windows | `%APPDATA%\app.flowgauge.desktop\` |
| Linux | `~/.local/share/app.flowgauge.desktop/` |

| File | Purpose |
|---|---|
| `usage.sqlite3` (with `usage.sqlite3-wal` and `usage.sqlite3-shm`) | The usage store: content-free Turn records (tokens, model, timestamp, working directory, branch, repository, session start type), Codex work item decisions, Codex weekly allowance readings and the log sizes and modification times used for incremental refreshes |
| `usage-migrated.json` | Marker that the history in `usage.jsonl` has been moved into the store |
| `usage-deleted` | Empty file written by **Delete usage data**, so neither starting Flowgauge nor opening Usage reads your logs or a restored `usage.jsonl`, and the telemetry listener stays closed, until you click **Regenerate usage file**. This holds even if a file could not be deleted |
| `usage-delete-ended` | What **Regenerate usage file** renames the empty `usage-deleted` to once it succeeds. It lets launches refresh and the telemetry listener start, while nothing is at `usage-deleted`, a usage file exists and **Recording** is **On**. With no usage file, opening Usage does not read your logs or a restored `usage.jsonl` until you click **Regenerate usage file** |
| `usage.jsonl` | The backup left by an earlier version, never changed; Export writes the same format |
| `usage-index.json` | No longer used; read once during the move, then left alone |
| `usage-telemetry.jsonl` | Local spool of `{requestId, outputTokens}` pairs from Claude Code telemetry |
| `github-usage-pull-request-list.json` | Cached PR metadata saved per GitHub login for offline view and incremental refresh |

**Repository display in Usage.** Flowgauge reads the `origin` remote directly from `.git/config` for each turn's working directory—walking up no higher than your home directory, following linked worktrees to their main repository config, and stripping any embedded username, password, or token. It runs no `git` subprocess and follows symbolic links inside your Claude Code or Codex folders. A Turn whose folder is gone is read from the nearest folder that still exists below your home directory, never above a Codex worktree or another repository's `worktrees/<project>/` job folder, and a repository at your home directory itself never claims it. Where that folder is in no repository, a Codex Turn falls back to the remote Codex recorded for that checkout, and any other Turn is matched against folders Flowgauge has already attributed: first the longest one that still exists and contains it, then one with the same checkout name. A match naming two different repositories stays **Unattributed**, as does a Turn with no match, rather than being dropped. A repository that was transferred or renamed can show under both its old and new names. Antigravity Turns take their folder from Antigravity's conversation list instead; a folder ending in `/.claude/worktrees/job-<N>` gives the branch `job/<N>`, and a Turn with no saved folder stays **Unattributed**. A conversation the list records twice with different folders or parents also stays **Unattributed**. For Codex work item attribution and the information it needs from your logs, see [Desktop Usage](METRICS-WALKTHROUGH.md#desktop-usage-equivalent-cost-and-coach-conversation).

## Error, refusal, and recovery states

| State or error | Cause | How to recover |
|---|---|---|
| One folder missing | Shows `none at <path>; nothing read` for that source; scans the others | Run that tool once or, for Claude Code or Codex, enter its folder path, then click **Regenerate usage file**. Antigravity's folder has no path field. |
| Antigravity conversation list missing or unreadable | Shows `conversation list not found` or `conversation list could not be read` on the Antigravity line; its Turns without a saved folder show as **Unattributed** | For *not found*, run Antigravity once so its list exists. For *could not be read*, remove any link on its path. A list over 512 MiB, or one without the expected table, is never read. Then click **Regenerate usage file**. |
| All folders missing | Refuses and writes nothing | Enter a valid Claude Code or Codex folder, or run any of the three tools once, then regenerate |
| Corrupt old usage file | `usage.jsonl` fails to parse, has duplicate keys, or contains an invalid work item decision. Nothing is changed. | Move `usage.jsonl` out of the app data folder to keep it, then click **Regenerate usage file** |
| Newer old usage file | `usage.jsonl` was written by a newer Flowgauge version | Update Flowgauge, then click **Regenerate usage file** |
| Corrupt usage file | `usage.sqlite3` cannot be read or has the wrong shape. Nothing is changed. | Close Flowgauge, move `usage.sqlite3` and its `-wal` and `-shm` files out of the app data folder, then click **Regenerate usage file** to rebuild from the logs still on disk |
| Newer usage file | `usage.sqlite3` was written by a newer Flowgauge version | Update Flowgauge to read it |
| Move did not check out | The copy of `usage.jsonl` in `usage.sqlite3` differed from the original (the message names which check). Nothing is changed and `usage.jsonl` is untouched. | Click **Regenerate usage file** to try again |
| Recording paused | **Recording** is **Paused**, so Regenerate and launch refreshes read nothing | Turn off **Pause tracking** to read new usage; if a delete is still waiting for **Regenerate usage file**, click that too |
| Usage file on hold | **Delete usage data** was used, and a usage file is still there. An update also shows this once if you deleted and regenerated in an earlier version | If **Pause tracking** is on, turn it off first. Then click **Regenerate usage file** |
| **Regenerate usage file** keeps failing with a file error while a delete is waiting for it | Something other than Flowgauge's own empty file may be at `usage-deleted` or `usage-delete-ended` in the app data folder, such as a file you saved there. Flowgauge never moves or replaces it | If so, move it out of the app data folder, then click **Regenerate usage file**. Moving it out of `usage-deleted` ends the wait by itself, so Flowgauge can read logs and start the telemetry listener at its next start, or read logs when you next open Usage, even before you click |
| Export target reserved | The export target is one of Flowgauge's own usage files, such as `usage.jsonl` or `usage.sqlite3` in the app data folder | Choose another name or folder for the export |
| Busy or I/O error | Another run is still going, or a read or write failed | Usage stays readable while logs are read. Export, **Recording** and **Delete usage data** need the run to finish first, so try again then. Otherwise check folder permissions and free space, and retry |
| Telemetry `port-in-use` | Another program holds port `14318` | Close the conflicting program, then press **Regenerate** |
| Telemetry `usage-file-off` | The usage file has not been started or was deleted, or a delete is waiting for **Regenerate usage file** | Press **Regenerate** to start the usage file and listener |
| Telemetry `recording-paused` | **Recording** is **Paused** | Turn off **Pause tracking**; if a delete is still waiting for **Regenerate usage file**, click that too |
| Telemetry reports rejected or dropped | Reports lacked request ID/output count, or arrived while busy/out of space | Update Claude Code if rejections rise; press **Regenerate** and check disk space if drops rise |
| Turn usage tracking off | Stop launch refreshes and port `14318` listener | Turn on **Pause tracking**. To remove the files too, see [Clearing your data](PRIVACY.md#clearing-your-data). |
| Remove saved PR list | Clear cached GitHub PR metadata | Click **Disconnect** on GitHub (deletes `github-usage-pull-request-list.json`), or delete the file manually |

## Where to go next

- [Privacy](PRIVACY.md) details data custody for local usage files, telemetry, and GitHub reads.
- [Metrics](METRICS.md) explains flow and engineering metrics shown alongside coding usage.
- [Build and usage terms](../GLOSSARY.md#build-and-usage) defines Usage, Turn, Cache read, Cache write, Equivalent cost, Priced merge cohort, Price epoch, Unpriced, Cache hit ratio, and Unattributed.
