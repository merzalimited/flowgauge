use super::database::{self, read_snapshot, recording, save, RecordingState, StoreUpdate};
use super::delete::{delete_usage_data, UsageDeleted};
use super::discovery::source_root;
use super::export::{export, export_turns, EXPORT_FILE_NAME, TURNS_EXPORT_FILE_NAME};
use super::failure::UsageFailure;
use super::regenerate::{regenerate_on_request, RegenerateTrigger, UsageStatus};
use super::store::{write_atomically, USAGE_FILE};
use super::summary::{self, PageList, UsageExtent, UsageQuery};
use super::{single_flight, tauri_error, UsageLocks};

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;

use crate::diagnostics::event_line;
use crate::sync::lock_field;
use crate::telemetry::{TelemetryListener, TelemetryStatus};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, FilePath};

#[derive(Default)]
pub struct UsageState {
    // The writer makes regenerate single-flight: a call while another runs gets `busy` instead of
    // queueing a second read of the same folder. The view's reads answer beside it.
    locks: UsageLocks,
    // The last read's stage times and sizes, held for the page's next open report to print.
    last_read: Mutex<Option<NativeRead>>,
    selections: SelectionReads,
    telemetry: Arc<TelemetryListener>,
}

// Every unfinished selection read, by the page's number for it, with the flag that stops it. The read
// owns its flag, so a finished read's no longer upgrades.
#[derive(Default)]
pub(super) struct SelectionReads(Mutex<Vec<(u64, Weak<AtomicBool>)>>);

impl SelectionReads {
    // The flag a summary read stops on, held for as long as the read runs. A selection stops every
    // unfinished one with a lower number, in whatever order they arrived. One with a lower or equal number
    // stops none of them and is not stopped on arrival: calls can arrive out of order, and a reloaded page
    // counts from the start again. A read with no number, an open's or a refresh's, stops nothing and is
    // never stopped.
    pub(super) fn begin(&self, selection: Option<u64>) -> Arc<AtomicBool> {
        let stop = Arc::new(AtomicBool::new(false));
        if let Some(selection) = selection {
            let mut reads = lock_field(&self.0);
            reads.retain(|(number, read)| {
                let Some(read) = read.upgrade() else {
                    return false;
                };
                if *number < selection {
                    read.store(true, Ordering::Relaxed);
                }
                *number >= selection
            });
            reads.push((selection, Arc::downgrade(&stop)));
        }
        stop
    }
}

// What the native side measured of one open of the Usage view: the extent read's stage times and
// encoded size, and the encoded size of the summary the same open asked for, which is None until
// that summary answers.
#[derive(Clone, Copy)]
pub(super) struct NativeRead {
    open: u64,
    read_ms: u64,
    encode_ms: u64,
    extent_bytes: u64,
    wire_bytes: Option<u64>,
}

// The extent as `usage_extent` answers it, with the store's revision, which the page sends back with
// each summary and page it asks for.
#[derive(Serialize)]
struct RevisedExtent {
    revision: u64,
    #[serde(flatten)]
    extent: UsageExtent,
}

fn data_folder(store: &Path) -> &Path {
    store
        .parent()
        .expect("the usage file sits in the data folder")
}

// Answers the store's extent as JSON text for `open`; an extent asked for with none leaves the slot
// alone. Open ids rise with each open. The slot is cleared first of this open's or an older open's
// measurement, so an extent that ends busy or failed leaves no earlier sizes behind for a report to
// claim, and it then takes this open's read time, encode time and size unless a newer open's
// measurement holds it.
pub(super) fn extent_measured(
    locks: &UsageLocks,
    store: &Path,
    open: Option<u64>,
    last_read: &Mutex<Option<NativeRead>>,
) -> Result<String, UsageFailure> {
    if let Some(open) = open {
        let mut slot = lock_field(last_read);
        if slot.is_some_and(|read| read.open <= open) {
            *slot = None;
        }
    }
    let started = Instant::now();
    let extent = read_snapshot(locks, data_folder(store), true, None, |conn, revision| {
        summary::usage_extent(conn).map(|extent| RevisedExtent { revision, extent })
    })?;
    let read_ms = started.elapsed().as_millis() as u64;
    let encoding = Instant::now();
    // All numeric values are finite.
    let answer = serde_json::to_string(&extent).expect("a usage extent serialises");
    if let Some(open) = open {
        let mut slot = lock_field(last_read);
        if slot.is_none_or(|read| read.open <= open) {
            *slot = Some(NativeRead {
                open,
                read_ms,
                encode_ms: encoding.elapsed().as_millis() as u64,
                extent_bytes: answer.len() as u64,
                wire_bytes: None,
            });
        }
    }
    Ok(answer)
}

// Answers the summary of `query` with its tool variants as JSON text, refused as usage-changed when
// the store no longer holds `revision`. The slot measures the complete answer, including tool
// variants, only for the matching open. A busy, refused, stopped or failed read clears that figure so
// the report never shows an earlier answer's size. A read told to `stop` answers `cancelled`.
pub(super) fn summary_measured(
    locks: &UsageLocks,
    store: &Path,
    query: &UsageQuery,
    revision: u64,
    open: Option<u64>,
    last_read: &Mutex<Option<NativeRead>>,
    stop: &AtomicBool,
) -> Result<String, UsageFailure> {
    let summary = read_snapshot(
        locks,
        data_folder(store),
        true,
        Some(revision),
        |conn, _| summary::tool_summaries(conn, query, stop),
    )
    // All numeric values are finite.
    .map(|summary| {
        serde_json::to_string(&summary.wire(query)).expect("a usage summary serialises")
    });
    if let (Some(open), Some(read)) = (open, lock_field(last_read).as_mut()) {
        if read.open == open {
            read.wire_bytes = summary.as_ref().ok().map(|answer| answer.len() as u64);
        }
    }
    summary
}

// Answers the page of `list` from `offset` in the summary of `query` as JSON text, refused as
// usage-changed when the store no longer holds `revision`. It reads the ledger as it stands: with
// none ready it answers no-usage-file, and it migrates, creates and marks nothing.
pub(super) fn page_measured(
    locks: &UsageLocks,
    store: &Path,
    query: &UsageQuery,
    list: &PageList,
    offset: u32,
    revision: u64,
) -> Result<String, UsageFailure> {
    read_snapshot(
        locks,
        data_folder(store),
        false,
        Some(revision),
        |conn, _| summary::usage_summary(conn, query).map(|summary| summary.page_of(list, offset)),
    )
}

// The body of `usage_regenerate` once the folders are resolved, holding the writer from before the
// run until its listener has started, with the store's write and the listener's start passed in, so
// a test can stand them in. A held writer answers `busy`, and only an accepted run reaches `listen`.
#[allow(clippy::too_many_arguments)] // regenerate_on_request's inputs passed through, the writer's lock beside its own, plus `listen`
pub(super) fn regenerate_then_listen(
    locks: &UsageLocks,
    claude_root: &Path,
    codex_root: &Path,
    home: &Path,
    data_dir: &Path,
    display_name: Option<&str>,
    trigger: RegenerateTrigger,
    telemetry: &TelemetryListener,
    save: impl FnOnce(&mut Connection, &StoreUpdate<'_>) -> Result<(), UsageFailure>,
    listen: impl FnOnce(&Path),
) -> Result<UsageStatus, UsageFailure> {
    single_flight(&locks.writer, || {
        let status = regenerate_on_request(
            &locks.access,
            claude_root,
            codex_root,
            home,
            data_dir,
            display_name,
            trigger,
            telemetry,
            write_atomically,
            save,
        )?;
        listen(data_dir);
        Ok(status)
    })
}

#[tauri::command]
pub async fn usage_regenerate<R: tauri::Runtime>(
    app: AppHandle<R>,
    claude_dir: Option<String>,
    codex_dir: Option<String>,
    display_name: Option<String>,
    trigger: RegenerateTrigger,
) -> Result<UsageStatus, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let usage = app.state::<UsageState>();
        let home = app.path().home_dir().map_err(tauri_error)?;
        let data_dir = app.path().app_data_dir().map_err(tauri_error)?;
        let config_dir = std::env::var("CLAUDE_CONFIG_DIR").ok();
        let codex_home = std::env::var("CODEX_HOME").ok();
        let claude_root = source_root(
            claude_dir.as_deref(),
            config_dir.as_deref(),
            &home,
            ".claude",
        );
        let codex_root = source_root(codex_dir.as_deref(), codex_home.as_deref(), &home, ".codex");
        regenerate_then_listen(
            &usage.locks,
            &claude_root,
            &codex_root,
            &home,
            &data_dir,
            display_name.as_deref(),
            trigger,
            &usage.telemetry,
            save,
            |data_dir| usage.telemetry.ensure_started(data_dir),
        )
    })
    .await
    .map_err(tauri_error)?
}

// The path the person picked in the save dialog, or none when they cancelled it.
fn chosen_target(answer: Option<FilePath>) -> Option<PathBuf> {
    answer.and_then(|path| path.into_path().ok())
}

// The body of `usage_export` with the save dialog passed in, so a test can stand one in.
fn usage_export_to<R: tauri::Runtime>(
    app: &AppHandle<R>,
    ask: impl FnOnce(&str) -> Option<FilePath>,
) -> Result<String, UsageFailure> {
    let store = app
        .path()
        .app_data_dir()
        .map_err(tauri_error)?
        .join(USAGE_FILE);
    export(&app.state::<UsageState>().locks, &store, || {
        chosen_target(ask(EXPORT_FILE_NAME))
    })
}

// The body of `usage_export_turns` with the save dialog passed in, so a test can stand one in.
fn usage_export_turns_to<R: tauri::Runtime>(
    app: &AppHandle<R>,
    query: &UsageQuery,
    revision: u64,
    ask: impl FnOnce(&str) -> Option<FilePath>,
) -> Result<String, UsageFailure> {
    let store = app
        .path()
        .app_data_dir()
        .map_err(tauri_error)?
        .join(USAGE_FILE);
    export_turns(
        &app.state::<UsageState>().locks,
        &store,
        query,
        revision,
        || chosen_target(ask(TURNS_EXPORT_FILE_NAME)),
    )
}

// The save dialog is opened from Rust, so no capability grants the webview the dialog plugin's
// commands.
#[tauri::command]
pub async fn usage_export(app: AppHandle) -> Result<String, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        usage_export_to(&app, |name| {
            app.dialog().file().set_file_name(name).blocking_save_file()
        })
    })
    .await
    .map_err(tauri_error)?
}

// The Turns the view's figures count for `query`, as CSV, through the same save dialog, while the
// store is still at `revision`, the one those figures were read at.
#[tauri::command]
pub async fn usage_export_turns(
    app: AppHandle,
    query: UsageQuery,
    revision: u64,
) -> Result<String, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        usage_export_turns_to(&app, &query, revision, |name| {
            app.dialog().file().set_file_name(name).blocking_save_file()
        })
    })
    .await
    .map_err(tauri_error)?
}

// The Usage view's first read of an open: the filter options and bounds of the whole store. The
// answer is JSON text, which Tauri sends as the body of its `ipc` request and the page reads with
// `response.json()`.
#[tauri::command]
pub async fn usage_extent(
    app: AppHandle,
    open: Option<u64>,
) -> Result<tauri::ipc::Response, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app
            .path()
            .app_data_dir()
            .map_err(tauri_error)?
            .join(USAGE_FILE);
        let usage = app.state::<UsageState>();
        extent_measured(&usage.locks, &store, open, &usage.last_read).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(tauri_error)?
}

// The selection and its tool variants, answered as `usage_extent` answers. The page sends
// `open` so the answer's size is recorded against that open's extent, and `selection` to number a
// read of a changed selection.
#[tauri::command]
pub async fn usage_summary<R: tauri::Runtime>(
    app: AppHandle<R>,
    query: UsageQuery,
    revision: u64,
    open: Option<u64>,
    selection: Option<u64>,
) -> Result<tauri::ipc::Response, UsageFailure> {
    // Numbered before the read is queued, so a later selection stops this one even while it waits.
    let stop = app.state::<UsageState>().selections.begin(selection);
    tauri::async_runtime::spawn_blocking(move || {
        let store = app
            .path()
            .app_data_dir()
            .map_err(tauri_error)?
            .join(USAGE_FILE);
        let usage = app.state::<UsageState>();
        summary_measured(
            &usage.locks,
            &store,
            &query,
            revision,
            open,
            &usage.last_read,
            &stop,
        )
        .map(tauri::ipc::Response::new)
    })
    .await
    .map_err(tauri_error)?
}

// The next page of one long list of the summary of `query`, answered as `usage_summary` answers.
#[tauri::command]
pub async fn usage_page<R: tauri::Runtime>(
    app: AppHandle<R>,
    query: UsageQuery,
    list: PageList,
    offset: u32,
    revision: u64,
) -> Result<tauri::ipc::Response, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app
            .path()
            .app_data_dir()
            .map_err(tauri_error)?
            .join(USAGE_FILE);
        let usage = app.state::<UsageState>();
        page_measured(&usage.locks, &store, &query, &list, offset, revision)
            .map(tauri::ipc::Response::new)
    })
    .await
    .map_err(tauri_error)?
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum UsageOpenOutcome {
    Complete,
    Empty,
    Failed,
    Superseded,
}

// What the page measured of one open of the Usage view, `open` naming it. A stage the open did not reach is None;
// the page sends whole milliseconds, which a u64 refuses to take as a fraction.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageOpenReport {
    open: u64,
    outcome: UsageOpenOutcome,
    round_trip_ms: Option<u64>,
    parse_ms: Option<u64>,
    add_up_ms: Option<u64>,
    paint_script_ms: Option<u64>,
    paint_frame_ms: Option<u64>,
    busy_wait_ms: u64,
    busy_polls: u32,
    rows: Option<u64>,
}

// Durations, counts and fixed labels only, never a path or a row's text. Native read is the
// extent's store read, encode its serialising in Rust, and transfer the page's round trip minus
// both: the bridge crossing both ways and the page's JSON parse of the body. `extent_bytes` and
// `wire_bytes` are the extent's and the summary's encoded sizes, and `over_budget` is whether
// their sum exceeds 1,000,000 bytes: an oversized answer is flagged and its figures stay exact. An
// open with no native read, or whose measurement was taken for another open, has no read time,
// encode time or transfer, and an open whose sizes are missing has no sizes and no flag, never a
// zero.
fn usage_open_line(report: &UsageOpenReport, native: Option<NativeRead>) -> String {
    let native = native.filter(|read| read.open == report.open);
    let figure = |value: Option<u64>| value.map_or("unavailable".to_string(), |v| v.to_string());
    let sizes = native.and_then(|read| Some((read.extent_bytes, read.wire_bytes?)));
    let outcome = match report.outcome {
        UsageOpenOutcome::Complete => "complete",
        UsageOpenOutcome::Empty => "empty",
        UsageOpenOutcome::Failed => "failed",
        UsageOpenOutcome::Superseded => "superseded",
    };
    event_line(
        "usage open",
        &format!(
            "outcome={outcome} native_read_ms={} encode_ms={} transfer_ms={} parse_ms={} \
             add_up_ms={} paint_script_ms={} paint_frame_ms={} busy_wait_ms={} busy_polls={} \
             extent_bytes={} wire_bytes={} over_budget={} rows={}",
            figure(native.map(|read| read.read_ms)),
            figure(native.map(|read| read.encode_ms)),
            figure(
                report
                    .round_trip_ms
                    .zip(native)
                    .and_then(|(round_trip, read)| {
                        round_trip
                            .checked_sub(read.read_ms)?
                            .checked_sub(read.encode_ms)
                    })
            ),
            figure(report.parse_ms),
            figure(report.add_up_ms),
            figure(report.paint_script_ms),
            figure(report.paint_frame_ms),
            report.busy_wait_ms,
            report.busy_polls,
            figure(sizes.map(|(extent, _)| extent)),
            figure(sizes.map(|(_, wire)| wire)),
            sizes.map_or("unavailable", |(extent, wire)| {
                if extent + wire > 1_000_000 {
                    "true"
                } else {
                    "false"
                }
            }),
            figure(report.rows),
        ),
    )
}

// Only a report that carries a round trip takes the slot, so a superseded or failed open leaves
// it for the open whose read it holds.
#[tauri::command]
pub fn usage_open_report(app: AppHandle, report: UsageOpenReport) {
    let native = report
        .round_trip_ms
        .and_then(|_| lock_field(&app.state::<UsageState>().last_read).take());
    log::info!("{}", usage_open_line(&report, native));
}

// App launch opens the telemetry listener only while the usage file is started, Recording is On and
// no delete is in force.
pub fn launch_telemetry(app: &AppHandle) {
    if let Ok(data_dir) = app.path().app_data_dir() {
        app.state::<UsageState>().telemetry.launch(&data_dir);
    }
}

// `usage_recording` and `usage_set_recording`'s answer.
#[derive(Debug, Serialize)]
pub struct Recording {
    recording: RecordingState,
}

// Sets Recording under the writer lock. Paused is persisted first and answered only once the
// listener has stopped; On is persisted, then `start` opens the listener unless a delete is in
// force. With no ready store, nothing is written and the listener is left as it is.
pub(crate) fn set_recording(
    lock: &Mutex<()>,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
    on: bool,
    start: impl FnOnce(),
) -> Result<Recording, UsageFailure> {
    single_flight(lock, || {
        let recording = database::set_recording(data_dir, on)?;
        match recording {
            RecordingState::Paused => telemetry.pause(),
            RecordingState::On => {
                telemetry.resume();
                start();
            }
            RecordingState::NotStarted => {}
        }
        Ok(Recording { recording })
    })
}

pub(super) fn read_recording(lock: &Mutex<()>, data_dir: &Path) -> Result<Recording, UsageFailure> {
    single_flight(lock, || {
        recording(data_dir).map(|recording| Recording { recording })
    })
}

// Reads the setting under the writer lock, so a regenerate or delete in progress answers
// busy, and without migrating, so pending history answers not-started.
#[tauri::command]
pub async fn usage_recording(app: AppHandle) -> Result<Recording, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(tauri_error)?;
        read_recording(&app.state::<UsageState>().locks.writer, &data_dir)
    })
    .await
    .map_err(tauri_error)?
}

#[tauri::command]
pub async fn usage_set_recording(app: AppHandle, on: bool) -> Result<Recording, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(tauri_error)?;
        let usage = app.state::<UsageState>();
        set_recording(&usage.locks.writer, &data_dir, &usage.telemetry, on, || {
            usage.telemetry.ensure_started(&data_dir)
        })
    })
    .await
    .map_err(tauri_error)?
}

#[tauri::command]
pub async fn usage_delete(app: AppHandle) -> Result<UsageDeleted, UsageFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(tauri_error)?;
        let usage = app.state::<UsageState>();
        delete_usage_data(&usage.locks, &data_dir, &usage.telemetry)
    })
    .await
    .map_err(tauri_error)?
}

// Answers from the listener's counters and state alone, never the writer lock, so the
// panel's poll is not held up by a running regenerate.
#[tauri::command]
pub fn usage_telemetry_status(app: AppHandle) -> TelemetryStatus {
    telemetry_status(&app.state::<UsageState>())
}

fn telemetry_status(usage: &UsageState) -> TelemetryStatus {
    usage.telemetry.status()
}

#[cfg(test)]
mod tests;
