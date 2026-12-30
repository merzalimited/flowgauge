use super::antigravity::{fill_workspaces, read_workspaces, saved_attribution, ROOT};
use super::database::{
    create_store, deletion_in_force, deletion_recorded, end_deletion, history_exists, load,
    open_store, open_store_excluding_reads, stored_recording, MigrationMarker, RecordingState,
    StoreUpdate,
};
use super::discovery::{
    antigravity_brain, antigravity_transcript_paths, codex_rollout_paths, transcript_paths,
};
use super::failure::UsageFailure;
use super::merge::{merge_turns, read_transcripts, TurnCopies};
use super::repositories::{known_remotes, resolve_repositories, RepositoryRule};
use super::store::{TranscriptCursor, UsageStore};
use super::{io_error, is_zero, OutputSource, Source, UsageRow, RUNTIME_CLAUDE_CODE};

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::SystemTime;
use std::{fs, io};

use crate::json_lines::json_line;
use crate::sync::lock_field;
use crate::telemetry::{
    read_spool, read_spool_tail, SpoolRecord, SpoolTail, TelemetryListener, SPOOL_FILE,
};
use crate::time::epoch_ms;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

// The counts cover the whole store and every transcript still on disk, not only what this run
// re-read, so a run over an unchanged folder reports the same figures as the run before it.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStatus {
    folder: String,
    claude_found: bool,
    codex_folder: String,
    codex_found: bool,
    antigravity_folder: String,
    antigravity_found: bool,
    // `read`, `missing` or `unreadable`: whether Antigravity's conversation list gave folders.
    antigravity_workspaces: &'static str,
    pub(super) rows: usize,
    pub(super) skipped: u64,
    pub(super) unkeyed: u64,
    #[serde(skip_serializing_if = "is_zero")]
    allowance_skipped: u64,
    pub(super) unattributed: usize,
    last_run: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    migration_marker: Option<MigrationMarker>,
}

// How many of the spool records no turn holds compaction keeps, the newest: a request that never
// appears in a transcript, or a turn whose transcript has not arrived yet.
const MAX_UNMATCHED: usize = 5_000;

// Brings the store in `data_dir` up to date with the transcripts under `claude_root`, the
// rollouts under `codex_root` and the Antigravity transcripts under `home`, and returns its
// status. Pending history is migrated first, before any folder is looked at, and a store whose
// Recording is Paused is refused before any folder is looked at either. The rows and the cursors
// are saved together, so a failed save leaves the old cursors and the next run re-reads those
// transcripts rather than skipping rows the store never received.
// A turn whose transcript left its output unrecorded takes the count Claude Code's telemetry
// reported for its request id, and the spool is then compacted to the records no turn holds.
// `write` is the spool's file write and `save` the store's, test seams.
#[allow(clippy::too_many_arguments)] // the folders and settings read, plus the two write seams
pub(super) fn regenerate(
    claude_root: &Path,
    codex_root: &Path,
    home: &Path,
    data_dir: &Path,
    display_name: Option<&str>,
    telemetry: &TelemetryListener,
    mut write: impl FnMut(&Path, &str) -> io::Result<()>,
    save: impl FnOnce(&mut Connection, &StoreUpdate<'_>) -> Result<(), UsageFailure>,
) -> Result<UsageStatus, UsageFailure> {
    let opened = open_store(data_dir)?;
    if let Some(opened) = &opened {
        if stored_recording(&opened.conn)? == RecordingState::Paused {
            return Err(UsageFailure::RecordingPaused);
        }
    }
    // A Claude Code root without its projects folder, a Codex root holding neither rollout
    // folder, or an Antigravity root without its conversations folder or reached through a link,
    // is missing and reads nothing; only all three missing is an error.
    let projects = claude_root.join("projects");
    let claude_found = projects.is_dir();
    let codex_found =
        codex_root.join("sessions").is_dir() || codex_root.join("archived_sessions").is_dir();
    let antigravity_root = home.join(ROOT);
    let antigravity_found = antigravity_brain(home).is_some();
    if !claude_found && !codex_found && !antigravity_found {
        return Err(UsageFailure::UsageFoldersMissing {
            claude: claude_root.to_string_lossy().into_owned(),
            codex: codex_root.to_string_lossy().into_owned(),
            antigravity: antigravity_root.to_string_lossy().into_owned(),
        });
    }
    // Only cursors the current reader wrote are loaded: an earlier reader may have left the start
    // type or other keys unfilled, which requires reading every transcript.
    let (
        UsageStore {
            turns: mut store,
            mut allowance_readings,
        },
        previous,
    ) = match &opened {
        Some(opened) => load(&opened.conn)?,
        None => Default::default(),
    };

    // Unchanged transcripts keep their cursors; a transcript gone from disk counts no longer, and
    // its rows stay in the store.
    let mut cursors = BTreeMap::new();
    let mut unchanged = BTreeMap::new();
    let mut changed = Vec::new();
    let claude_paths = if claude_found {
        transcript_paths(&projects).map_err(io_error)?
    } else {
        Vec::new()
    };
    let codex_paths = codex_rollout_paths(codex_root).map_err(io_error)?;
    let read_set = claude_paths
        .into_iter()
        .map(|path| (Source::ClaudeCode, path))
        .chain(codex_paths.into_iter().map(|path| (Source::Codex, path)))
        .chain(antigravity_transcript_paths(home));
    for (source, path) in read_set {
        let metadata = match source {
            Source::Antigravity => fs::symlink_metadata(&path),
            Source::ClaudeCode | Source::Codex => fs::metadata(&path),
        }
        .map_err(io_error)?;
        let (size, mtime_ms) = (metadata.len(), epoch_ms(metadata.modified().ok()));
        let key = path.to_string_lossy().into_owned();
        match previous.get(&key) {
            Some(cursor) if (cursor.size, cursor.mtime_ms) == (size, mtime_ms) => {
                cursors.insert(key.clone(), cursor.clone());
                unchanged.insert(key, (source, path));
            }
            _ => changed.push((source, path, key, size, mtime_ms)),
        }
    }
    let known = known_remotes(store.values());
    let paths: Vec<(Source, PathBuf)> = changed
        .iter()
        .map(|(source, path, ..)| (*source, path.clone()))
        .collect();
    let mut turns = TurnCopies::default();
    let yields = read_transcripts(&paths, &mut turns, home).map_err(io_error)?;

    // Read unchanged transcripts sharing a Turn or Claude Code session with the previous or
    // current contents of a changed transcript, so their counts and route evidence enter the fold.
    let affected_reads = changed
        .iter()
        .filter_map(|(_, _, key, ..)| previous.get(key).map(|cursor| &cursor.read))
        .chain(&yields);
    let mut affected_turns = affected_reads
        .clone()
        .flat_map(|read| read.turn_ids.iter().cloned())
        .collect();
    let mut affected_sessions = affected_reads
        .flat_map(|read| read.claude_session_ids.iter().cloned())
        .collect();
    let sharing: Vec<(Source, PathBuf)> =
        sharing_transcripts(&cursors, &mut affected_turns, &mut affected_sessions)
            .iter()
            .map(|key| unchanged[key].clone())
            .collect();
    read_transcripts(&sharing, &mut turns, home).map_err(io_error)?;
    // The lock covers only the spool's read, so a record the receiver appends meanwhile is not
    // kept waiting while the store is written. A run that starts without a store joins nothing
    // from the spool and leaves it as it is.
    let first = if opened.is_some() {
        let _spool = lock_field(&telemetry.spool);
        read_spool(data_dir).map_err(io_error)?
    } else {
        None
    };
    // The counts earlier runs recovered, whose spool lines compaction has dropped, then the
    // spool's.
    let mut telemetry_counts: BTreeMap<String, u64> = store
        .values()
        .filter(|row| row.output_source == Some(OutputSource::Telemetry))
        .map(|row| (row.turn_id.clone(), row.output_tokens))
        .collect();
    telemetry_counts.extend(
        first
            .iter()
            .flat_map(|read| &read.records)
            .map(|record| (record.request_id.clone(), record.output_tokens)),
    );
    turns.apply_retained_claude_start_types(&mut store);
    allowance_readings.append(&mut turns.allowance_readings);
    let merged = merge_turns(turns, home, &known, &store);
    // Read before the re-read rows replace the stored ones, which carry no folder yet.
    let saved = saved_attribution(&store);
    store.extend(
        merged
            .into_iter()
            .map(|row| ((row.runtime.clone(), row.turn_id.clone()), row)),
    );
    let workspaces = read_workspaces(home);
    fill_workspaces(&mut store, &saved, &workspaces);
    for row in store
        .values_mut()
        .filter(|row| row.output_recorded == Some(false))
    {
        if let Some(&count) = telemetry_counts.get(&row.turn_id) {
            row.output_tokens = count;
            row.output_recorded = Some(true);
            row.output_source = Some(OutputSource::Telemetry);
        }
    }
    for ((_, _, key, size, mtime_ms), read) in changed.into_iter().zip(yields) {
        let cursor = TranscriptCursor {
            size,
            mtime_ms,
            read,
        };
        cursors.insert(key, cursor);
    }

    // Every row a remote did not attribute is resolved again against every remote now stored, so
    // a row read before its repository's remote row arrived reads as it would from scratch. A
    // `remote` row keeps its rule even once its folder is gone.
    let (mut rows, mut not_remote): (Vec<UsageRow>, Vec<UsageRow>) = store
        .into_values()
        .partition(|row| row.repository_rule == RepositoryRule::Remote);
    resolve_repositories(&mut not_remote, home, &known_remotes(&rows));
    rows.append(&mut not_remote);
    let display_name = display_name.map(str::trim).filter(|name| !name.is_empty());
    let last_run = epoch_ms(Some(SystemTime::now()));
    // A store's counters were written by this app, so totals past u64 mean it was altered.
    let total = |count: fn(&TranscriptCursor) -> u64| {
        cursors
            .values()
            .try_fold(0u64, |sum, cursor| sum.checked_add(count(cursor)))
            .ok_or(UsageFailure::UsageStoreCorrupt)
    };
    let skipped = total(|cursor| cursor.read.skipped)?;
    let unkeyed = total(|cursor| cursor.read.unkeyed)?;
    let allowance_skipped = total(|cursor| cursor.read.allowance_skipped)?;
    let (mut conn, migration_marker) = match opened {
        Some(opened) => (opened.conn, opened.marker),
        None => (create_store(data_dir)?, None),
    };
    save(
        &mut conn,
        &StoreUpdate {
            display_name,
            rows: &rows,
            allowance: &allowance_readings,
            transcripts: &cursors,
            last_run,
        },
    )?;
    // An applied count lives on in the store, which reseeds the join, so the spool keeps only the
    // records no Claude Code turn holds.
    let compaction = first.as_ref().map(|read| {
        let turns: BTreeSet<&str> = rows
            .iter()
            .filter(|row| row.runtime == RUNTIME_CLAUDE_CODE)
            .map(|row| row.turn_id.as_str())
            .collect();
        let unheld: Vec<&SpoolRecord> = read
            .records
            .iter()
            .filter(|record| !turns.contains(record.request_id.as_str()))
            .collect();
        let kept = &unheld[unheld.len().saturating_sub(MAX_UNMATCHED)..];
        (
            &read.bytes,
            kept.iter().map(json_line).collect::<String>(),
            kept.len(),
        )
    });
    // The records posted since the first read are carried over as they are. A spool deleted or
    // replaced since is the person's or the receiver's, so it is left as it is.
    let unmatched = match compaction {
        Some((bytes, mut compacted, kept)) => {
            let _spool = lock_field(&telemetry.spool);
            match read_spool_tail(data_dir, bytes).map_err(io_error)? {
                SpoolTail::Appended(tail) => {
                    compacted.extend(tail.iter().map(json_line));
                    write(&data_dir.join(SPOOL_FILE), &compacted).map_err(io_error)?;
                    kept
                }
                SpoolTail::Replaced => 0,
            }
        }
        None => 0,
    };
    let recovered = rows
        .iter()
        .filter(|row| row.output_source == Some(OutputSource::Telemetry))
        .count();
    telemetry.record_join(recovered as u64, unmatched as u64);
    Ok(UsageStatus {
        folder: claude_root.to_string_lossy().into_owned(),
        claude_found,
        codex_folder: codex_root.to_string_lossy().into_owned(),
        codex_found,
        antigravity_folder: antigravity_root.to_string_lossy().into_owned(),
        antigravity_found,
        antigravity_workspaces: workspaces.status,
        rows: rows.len(),
        skipped,
        unkeyed,
        allowance_skipped,
        unattributed: rows
            .iter()
            .filter(|row| row.repository_rule == RepositoryRule::Unattributed)
            .count(),
        last_run,
        migration_marker,
    })
}

// Follow overlapping Turn and Claude Code session IDs until every affected transcript is found.
fn sharing_transcripts(
    cursors: &BTreeMap<String, TranscriptCursor>,
    affected_turns: &mut BTreeSet<String>,
    affected_sessions: &mut BTreeSet<String>,
) -> BTreeSet<String> {
    let mut sharing = BTreeSet::new();
    loop {
        let more: Vec<&String> = cursors
            .iter()
            .filter(|(key, cursor)| {
                !sharing.contains(*key)
                    && (cursor
                        .read
                        .turn_ids
                        .iter()
                        .any(|id| affected_turns.contains(id))
                        || cursor
                            .read
                            .claude_session_ids
                            .iter()
                            .any(|id| affected_sessions.contains(id)))
            })
            .map(|(key, _)| key)
            .collect();
        if more.is_empty() {
            return sharing;
        }
        for key in more {
            let read = &cursors[key].read;
            affected_turns.extend(read.turn_ids.iter().cloned());
            affected_sessions.extend(read.claude_session_ids.iter().cloned());
            sharing.insert(key.clone());
        }
    }
}

// Why the page asks for a run: app launch, the reader opening Usage onto no usage file, or the person
// pressing Regenerate. A missing or unknown value is refused, so no caller starts a read by leaving
// it out.
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RegenerateTrigger {
    Launch,
    Open,
    Press,
}

// While a delete is in force, `Launch` and `Open` answer `delete-in-force` beside a store that
// survived it, else `not-started`. With no store and no history waiting to be migrated, `Launch`
// answers `not-started`, and so does `Open` once a delete is recorded. None of these answers reads
// anything under the Claude Code, Codex or Antigravity folder. Only a `Press` that succeeds ends
// the delete, before the listener may start; without a store, only `Press` reads the logs or
// migrates a restored `usage.jsonl` even then. The caller holds the writer. A migration holds
// `access` exclusively, and the scan that follows leaves it to the reads.
#[allow(clippy::too_many_arguments)] // regenerate's own inputs passed through, plus the lock and trigger
pub(super) fn regenerate_on_request(
    access: &RwLock<()>,
    claude_root: &Path,
    codex_root: &Path,
    home: &Path,
    data_dir: &Path,
    display_name: Option<&str>,
    trigger: RegenerateTrigger,
    telemetry: &TelemetryListener,
    write: impl FnMut(&Path, &str) -> io::Result<()>,
    save: impl FnOnce(&mut Connection, &StoreUpdate<'_>) -> Result<(), UsageFailure>,
) -> Result<UsageStatus, UsageFailure> {
    if trigger != RegenerateTrigger::Press && deletion_in_force(data_dir) {
        return Err(if history_exists(data_dir) {
            UsageFailure::DeleteInForce
        } else {
            UsageFailure::NotStarted
        });
    }
    let refused_without_history = match trigger {
        RegenerateTrigger::Launch => true,
        RegenerateTrigger::Open => deletion_recorded(data_dir),
        RegenerateTrigger::Press => false,
    };
    if refused_without_history && !history_exists(data_dir) {
        return Err(UsageFailure::NotStarted);
    }
    open_store_excluding_reads(access, data_dir, trigger == RegenerateTrigger::Press)?;
    let status = regenerate(
        claude_root,
        codex_root,
        home,
        data_dir,
        display_name,
        telemetry,
        write,
        save,
    )?;
    if trigger == RegenerateTrigger::Press {
        end_deletion(data_dir)?;
    }
    // A store that regenerate accepted has Recording On, so a pause the listener still holds is stale.
    telemetry.resume();
    Ok(status)
}

#[cfg(test)]
mod tests;
