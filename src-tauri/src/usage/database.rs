// The Usage store: `usage.sqlite3` in the app data folder, in WAL mode. It replaces `usage.jsonl`
// and `usage-index.json`, which a first open migrates and then never writes: `usage.jsonl` stays as
// the backup, and `usage-migrated.json` records that the migration ran, so removing the store never
// migrates that older history again over newer.
//
// Every write is an upsert: nothing a regenerate saves removes a Turn, an allowance reading or a
// transcript cursor.

use super::failure::{MigrationCheck, UsageFailure};
use super::prices::{price_turn, CalendarDate, TurnPrice, TurnTokens};
use super::store::{
    output_flags_admissible, parse_store_header, parse_store_line, usage_header, StoreLine,
    TranscriptCursor, UsageStore, INDEX_FILE, INDEX_READER, USAGE_FILE, USAGE_LINE_MAX_BYTES,
};
use super::view_readable::MAX_VIEW_COUNT;
use super::{
    held_or_busy, io_error, single_flight, CodexWorkItem, TranscriptRead, UsageLocks, UsageRow,
    WeeklyAllowance, RUNTIME_CODEX,
};

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::sync::{PoisonError, RwLock, RwLockReadGuard};

use crate::json_lines::json_line;
use rusqlite::types::Value as SqlValue;
use rusqlite::{ffi, params, params_from_iter, Connection, OpenFlags, Row, Transaction};
use serde::de::value::{Error as WordError, StrDeserializer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub(super) const STORE_FILE: &str = "usage.sqlite3";
pub(super) const MARKER_FILE: &str = "usage-migrated.json";
pub(super) const DELETED_FILE: &str = "usage-deleted";
pub(super) const DELETE_ENDED_FILE: &str = "usage-delete-ended";
const MARKER_TEMP: &str = "usage-migrated.json.tmp";
const SCHEMA: u32 = 1;

// The store's objects. A file claiming schema 1 is ready only when its objects are exactly these.
const SCHEMA_SQL: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE turns(
    kind TEXT NOT NULL CHECK (kind = 'turn'),
    runtime TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    output_recorded INTEGER CHECK (output_recorded IN (0, 1)),
    output_source TEXT CHECK (output_source IN ('transcript', 'telemetry')),
    cache_read_tokens INTEGER,
    cache_write_5m_tokens INTEGER,
    cache_write_1h_tokens INTEGER,
    cache_write_tokens INTEGER,
    thinking_tokens INTEGER,
    thread TEXT NOT NULL CHECK (thread IN ('main', 'subagent')),
    agent_type TEXT,
    working_directory TEXT NOT NULL,
    branch TEXT,
    repository TEXT,
    repository_rule TEXT NOT NULL CHECK (repository_rule IN ('remote', 'heuristic', 'unattributed')),
    start_type TEXT CHECK (start_type IN ('desktop-app', 'launcher', 'terminal', 'unattributed')),
    codex_work_item TEXT,
    PRIMARY KEY (runtime, turn_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX turns_timestamp ON turns(timestamp);
CREATE INDEX turns_repository ON turns(repository, timestamp);
CREATE INDEX turns_branch ON turns(repository, branch, timestamp);
CREATE TABLE allowance_readings(
    timestamp TEXT NOT NULL,
    used_percent REAL NOT NULL,
    resets_at_seconds INTEGER
) STRICT;
CREATE UNIQUE INDEX allowance_readings_key
    ON allowance_readings(timestamp, used_percent, ifnull(resets_at_seconds, -1));
CREATE TABLE transcripts(
    path TEXT PRIMARY KEY,
    reader INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    read TEXT NOT NULL
) STRICT, WITHOUT ROWID;
INSERT INTO meta VALUES ('schema', '1'), ('recording', 'on');
";

// The `turns` columns in `UsageRow` field order, which is also the usage file's key order.
pub(super) const TURN_COLUMNS: [&str; 23] = [
    "kind",
    "runtime",
    "turn_id",
    "session_id",
    "timestamp",
    "model",
    "input_tokens",
    "output_tokens",
    "output_recorded",
    "output_source",
    "cache_read_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "cache_write_tokens",
    "thinking_tokens",
    "thread",
    "agent_type",
    "working_directory",
    "branch",
    "repository",
    "repository_rule",
    "start_type",
    "codex_work_item",
];

// A migration whose marker write failed. The store is ready and authoritative; only a removal of
// the store before the next open retries the write would let the backup migrate again.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum MigrationMarker {
    Unwritten,
}

// Recording as a command answers it: On or Paused as a ready store holds it, or not-started.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum RecordingState {
    On,
    Paused,
    NotStarted,
}

// A ready store, opened read-write, and the marker's state when this open migrated or retried it.
pub(super) struct Store {
    pub(super) conn: Connection,
    pub(super) marker: Option<MigrationMarker>,
}

// What one regenerate saves, in one transaction.
pub(super) struct StoreUpdate<'a> {
    pub(super) display_name: Option<&'a str>,
    pub(super) rows: &'a [UsageRow],
    pub(super) allowance: &'a BTreeSet<WeeklyAllowance>,
    pub(super) transcripts: &'a BTreeMap<String, TranscriptCursor>,
    pub(super) last_run: u64,
}

// The cursor file as the store's predecessor wrote it; an earlier reader's cursors are not
// imported.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyIndex {
    #[serde(default)]
    reader: u32,
    transcripts: BTreeMap<String, TranscriptCursor>,
    last_run: u64,
}

// Whether the data folder holds history a launch should refresh: a store, or a usage file not yet
// migrated. After a delete a usage file is not history: only Press migrates it.
pub(super) fn history_exists(data_dir: &Path) -> bool {
    let store = data_dir.join(STORE_FILE);
    (present(&store) && !matches!(open_ready(&store), Ok(None))) || migration_pending(data_dir)
}

// Whether a delete ran here: its own marker, in force or ended, or the migration's, which a delete
// keeps.
pub(super) fn deletion_recorded(data_dir: &Path) -> bool {
    [DELETED_FILE, MARKER_FILE]
        .iter()
        .any(|name| recorded(data_dir, name))
        || deletion_ended(data_dir)
}

// Whether a delete still waits for Press: until then no log is read and no listener opens.
pub(crate) fn deletion_in_force(data_dir: &Path) -> bool {
    recorded(data_dir, DELETED_FILE)
}

// Whether a Press ended a delete. A path that cannot be checked counts, since that answer reads
// nothing until Press.
fn deletion_ended(data_dir: &Path) -> bool {
    match empty_file(&data_dir.join(DELETE_ENDED_FILE)) {
        Ok(ended) => ended,
        Err(error) => error.kind() != io::ErrorKind::NotFound,
    }
}

// Ends the delete in force, if any, by renaming its marker. Only the app's own empty file is moved
// or replaced. An error always means the delete is still in force.
pub(super) fn end_deletion(data_dir: &Path) -> Result<(), UsageFailure> {
    let unexpected = || UsageFailure::Io {
        error: "Other".to_string(),
    };
    let deleted = data_dir.join(DELETED_FILE);
    let ended = data_dir.join(DELETE_ENDED_FILE);
    match empty_file(&deleted) {
        Ok(true) => {}
        Ok(false) => return Err(unexpected()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_error(error)),
    }
    match empty_file(&ended) {
        Ok(true) => {}
        Ok(false) => return Err(unexpected()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(io_error(error)),
    }
    fs::rename(&deleted, &ended).map_err(io_error)?;
    // POSIX rename between two links to one file succeeds and moves nothing. A look that fails is
    // no error, since the rename already answered success.
    if present(&deleted) {
        return Err(unexpected());
    }
    Ok(())
}

// Whether the entry is an empty regular file, the only kind the app writes at either delete marker.
fn empty_file(path: &Path) -> io::Result<bool> {
    fs::symlink_metadata(path).map(|metadata| metadata.is_file() && metadata.len() == 0)
}

// Anything at the marker's path counts, and so does a path that cannot be checked.
fn recorded(data_dir: &Path, marker: &str) -> bool {
    !matches!(
        fs::symlink_metadata(data_dir.join(marker)),
        Err(error) if error.kind() == io::ErrorKind::NotFound
    )
}

fn migration_pending(data_dir: &Path) -> bool {
    unmigrated(data_dir) && !recorded(data_dir, DELETED_FILE) && !deletion_ended(data_dir)
}

fn unmigrated(data_dir: &Path) -> bool {
    present(&data_dir.join(USAGE_FILE)) && !present(&data_dir.join(MARKER_FILE))
}

fn present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

// Opens the ready store, migrating pending history into an absent or empty one first. With neither
// it returns None and creates nothing. History restored after a delete is not pending.
pub(super) fn open_store(data_dir: &Path) -> Result<Option<Store>, UsageFailure> {
    open_or_migrate(data_dir, migration_pending(data_dir))
}

// `open_store` for a caller holding the writer. Only an open with a migration to run, or its marker
// to write, holds `access` exclusively: it waits for the running reads and refuses new ones, while
// any other open leaves them alone. A `press` also migrates history restored after a delete.
pub(super) fn open_store_excluding_reads(
    access: &RwLock<()>,
    data_dir: &Path,
    press: bool,
) -> Result<Option<Store>, UsageFailure> {
    let pending = if press {
        unmigrated(data_dir)
    } else {
        migration_pending(data_dir)
    };
    let _excluding_reads = pending.then(|| access.write().unwrap_or_else(PoisonError::into_inner));
    open_or_migrate(data_dir, pending)
}

// A store file that is not a regular file, or that SQLite does not read as this schema's exact
// objects, is refused before anything writes to it.
fn open_or_migrate(data_dir: &Path, pending: bool) -> Result<Option<Store>, UsageFailure> {
    let path = data_dir.join(STORE_FILE);
    let exists = store_exists(&path)?;
    if exists && classify(&path)?.is_some() {
        let conn = open_read_write(&path)?;
        let marker = match migrated_from(&conn)? {
            Some(from) if !present(&data_dir.join(MARKER_FILE)) => write_marker(data_dir, &from),
            _ => None,
        };
        return Ok(Some(Store { conn, marker }));
    }
    if !pending {
        return Ok(None);
    }
    if !exists {
        create_file(&path).map_err(io_error)?;
    }
    let mut conn = open_read_write(&path)?;
    let marker = migrate(&mut conn, data_dir, insert_turn)?;
    Ok(Some(Store { conn, marker }))
}

// Whether the store file exists. A store path, or its `-wal` or `-shm`, that is not a regular file
// is refused, and so is a `-wal` or `-shm` without the store, which a store created beside it
// would read as its own. The store is looked for last: a first scan creates it before its `-wal`, so
// a read looking for it first could miss it, then find that `-wal` and take a new store for a
// corrupt one.
fn store_exists(path: &Path) -> Result<bool, UsageFailure> {
    let mut exists = false;
    let mut sidecar = false;
    for suffix in ["-wal", "-shm", ""] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        match fs::symlink_metadata(&file) {
            Ok(metadata) if !metadata.is_file() => return Err(UsageFailure::UsageStoreCorrupt),
            Ok(_) if suffix.is_empty() => exists = true,
            Ok(_) => sidecar = true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error(error)),
        }
    }
    if sidecar && !exists {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    Ok(exists)
}

// The ready store opened read-only, or None while there is none: no file, an empty one, or history
// still waiting to be migrated.
pub(super) fn open_ready(path: &Path) -> Result<Option<Connection>, UsageFailure> {
    if !store_exists(path)? {
        return Ok(None);
    }
    classify(path)
}

// Runs `read` on one snapshot of the ready store and its revision, beside a scan if one is running,
// migrating pending history first when `migrate` is set. A store that no longer holds the `revision`
// asked for answers usage-changed. It answers busy during a delete or a migration, and during a scan
// that has no store yet.
pub(super) fn read_snapshot<T>(
    locks: &UsageLocks,
    data_dir: &Path,
    migrate: bool,
    revision: Option<u64>,
    read: impl FnOnce(&Connection, u64) -> Result<T, UsageFailure>,
) -> Result<T, UsageFailure> {
    if migrate && migration_pending(data_dir) {
        let migrated = single_flight(&locks.writer, || {
            open_store_excluding_reads(&locks.access, data_dir, false).map(drop)
        });
        match migrated {
            // The writer is held, but a store that only lacks its marker is ready to read.
            Ok(()) | Err(UsageFailure::Busy) => {}
            Err(failure) => return Err(failure),
        }
    }
    if let Some(ready) = share_ready(&locks.access, data_dir)? {
        return read_shared(ready, revision, read);
    }
    // A scan may be about to commit the first store, or have done so since the look above.
    single_flight(&locks.writer, || {
        let ready = share_ready(&locks.access, data_dir)?.ok_or(UsageFailure::NoUsageFile)?;
        read_shared(ready, revision, read)
    })
}

// Shared access and the ready store opened under it, or None, holding nothing, while there is none.
fn share_ready<'a>(
    access: &'a RwLock<()>,
    data_dir: &Path,
) -> Result<Option<(RwLockReadGuard<'a, ()>, Connection)>, UsageFailure> {
    let sharing = held_or_busy(access.try_read())?;
    Ok(open_ready(&data_dir.join(STORE_FILE))?.map(|conn| (sharing, conn)))
}

// Several SELECTs make one answer, so the revision and all of them read inside one transaction. A summary's
// workers read through connections of their own, each held to this one's revision (`read_slices`).
fn read_shared<T>(
    ready: (RwLockReadGuard<'_, ()>, Connection),
    revision: Option<u64>,
    read: impl FnOnce(&Connection, u64) -> Result<T, UsageFailure>,
) -> Result<T, UsageFailure> {
    // Locals drop in reverse, so the store is closed before a delete may remove it.
    let (_sharing, mut conn) = ready;
    let snapshot = conn.transaction().map_err(store_error)?;
    let stored = stored_revision(&snapshot)?;
    if revision.is_some_and(|asked| asked != stored) {
        return Err(UsageFailure::UsageChanged);
    }
    read(&snapshot, stored)
}

// The Recording setting, read-only and with no migration: not-started until a store is ready.
pub(crate) fn recording(data_dir: &Path) -> Result<RecordingState, UsageFailure> {
    match open_ready(&data_dir.join(STORE_FILE))? {
        Some(conn) => stored_recording(&conn),
        None => Ok(RecordingState::NotStarted),
    }
}

// Whether a store is ready, which the telemetry listener needs besides Recording being On and no
// delete in force.
pub(crate) fn store_ready(data_dir: &Path) -> bool {
    matches!(
        recording(data_dir),
        Ok(RecordingState::On | RecordingState::Paused)
    )
}

// The setting a ready store holds; any other value was not written by this app.
pub(super) fn stored_recording(conn: &Connection) -> Result<RecordingState, UsageFailure> {
    match meta(conn, "recording")?.as_deref() {
        Some("on") => Ok(RecordingState::On),
        Some("paused") => Ok(RecordingState::Paused),
        _ => Err(UsageFailure::UsageStoreCorrupt),
    }
}

// How many saves changed a figure, 0 in a store that has not recorded one. Any value but plain digits
// within the page's exact integers was not written by this app.
pub(super) fn stored_revision(conn: &Connection) -> Result<u64, UsageFailure> {
    let Some(value) = meta(conn, "revision")? else {
        return Ok(0);
    };
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    value
        .parse()
        .ok()
        .filter(|&revision| revision <= MAX_VIEW_COUNT)
        .ok_or(UsageFailure::UsageStoreCorrupt)
}

// Persists Recording in a ready store. With none, nothing is written, a pending migration is not
// run, and the answer is not-started.
pub(super) fn set_recording(data_dir: &Path, on: bool) -> Result<RecordingState, UsageFailure> {
    let path = data_dir.join(STORE_FILE);
    if open_ready(&path)?.is_none() {
        return Ok(RecordingState::NotStarted);
    }
    let (state, value) = if on {
        (RecordingState::On, "on")
    } else {
        (RecordingState::Paused, "paused")
    };
    open_read_write(&path)?
        .execute(
            "UPDATE meta SET value = ?1 WHERE key = 'recording'",
            [value],
        )
        .map_err(store_error)?;
    Ok(state)
}

// A store for a regenerate that found no history, with no objects until its first save.
pub(super) fn create_store(data_dir: &Path) -> Result<Connection, UsageFailure> {
    fs::create_dir_all(data_dir).map_err(io_error)?;
    let path = data_dir.join(STORE_FILE);
    match create_file(&path) {
        // The empty store a refused migration left, which open_store classified.
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        created => created.map_err(io_error)?,
    }
    open_read_write(&path)
}

fn create_file(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(drop)
}

// A ready store's read-only connection, or None for one with no objects. Read-only, so a refused
// file, or a newer schema's rollback journal, is never written.
fn classify(path: &Path) -> Result<Option<Connection>, UsageFailure> {
    let conn = open(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let found = schema_objects(&conn).map_err(store_error)?;
    if found.is_empty() {
        return Ok(None);
    }
    let schema = conn
        .query_row("SELECT value FROM meta WHERE key = 'schema'", [], |row| {
            row.get::<_, String>(0)
        })
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or(UsageFailure::UsageStoreCorrupt)?;
    if schema > SCHEMA {
        return Err(UsageFailure::UsageStoreSchema { schema });
    }
    let expected = Connection::open_in_memory()
        .and_then(|memory| {
            memory.execute_batch(SCHEMA_SQL)?;
            schema_objects(&memory)
        })
        .map_err(store_error)?;
    if schema != SCHEMA || found != expected {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    Ok(Some(conn))
}

type SchemaObject = (String, String, String, Option<String>);

fn schema_objects(conn: &Connection) -> rusqlite::Result<Vec<SchemaObject>> {
    conn.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect()
}

pub(super) fn open(path: &Path, access: OpenFlags) -> Result<Connection, UsageFailure> {
    Connection::open_with_flags(
        path,
        access | OpenFlags::SQLITE_OPEN_NOFOLLOW | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(store_error)
}

fn open_read_write(path: &Path) -> Result<Connection, UsageFailure> {
    let conn = open(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))
        .and_then(|()| conn.execute_batch("PRAGMA synchronous = FULL"))
        .map_err(store_error)?;
    Ok(conn)
}

// A file SQLite cannot read as a database, or a value no writer of this schema stores, is a corrupt
// store; any other failure has no io::ErrorKind of its own.
pub(super) fn store_error(error: rusqlite::Error) -> UsageFailure {
    match error {
        rusqlite::Error::SqliteFailure(
            ffi::Error {
                code: ffi::ErrorCode::DatabaseCorrupt | ffi::ErrorCode::NotADatabase,
                ..
            },
            _,
        )
        | rusqlite::Error::Utf8Error(..)
        | rusqlite::Error::FromSqlConversionFailure(..)
        | rusqlite::Error::IntegralValueOutOfRange(..)
        | rusqlite::Error::InvalidColumnType(..) => UsageFailure::UsageStoreCorrupt,
        _ => UsageFailure::Io {
            error: "Other".to_string(),
        },
    }
}

// A record of `usage.jsonl` the store cannot hold as it reads, a duplicate key or a count above
// i64::MAX, refuses the file; any other failure is the store's.
fn insert_error(error: rusqlite::Error) -> UsageFailure {
    match error {
        rusqlite::Error::ToSqlConversionFailure(_)
        | rusqlite::Error::SqliteFailure(
            ffi::Error {
                code: ffi::ErrorCode::ConstraintViolation,
                ..
            },
            _,
        ) => UsageFailure::UsageFileCorrupt,
        error => store_error(error),
    }
}

// Moves `usage.jsonl` and the cursors of `usage-index.json` into the store in one transaction,
// which commits only once a second read of the file finds every record stored as it reads: the same
// length, then for each Turn its token counts, its price on its local date, and the whole row, then
// each allowance reading, then the count of Turns per runtime. `insert_turn` stores one Turn. After
// the commit the marker is written; a failed marker write leaves the store ready.
pub(super) fn migrate(
    conn: &mut Connection,
    data_dir: &Path,
    mut insert_turn: impl FnMut(&Transaction<'_>, &UsageRow) -> rusqlite::Result<()>,
) -> Result<Option<MigrationMarker>, UsageFailure> {
    let legacy = data_dir.join(USAGE_FILE);
    let tx = conn.transaction().map_err(store_error)?;
    tx.execute_batch(SCHEMA_SQL).map_err(store_error)?;
    let mut source = Source::default();
    let display_name = read_legacy(&legacy, |schema, line| {
        source.bytes += line.len() as u64;
        let Some(record) = record(schema, line)? else {
            return Ok(());
        };
        match record {
            StoreLine::Turn(row) => {
                insert_turn(&tx, &row).map_err(insert_error)?;
                *source.turns.entry(row.runtime).or_default() += 1;
            }
            StoreLine::Allowance(reading) => {
                insert_allowance(&tx, &reading, "INSERT").map_err(insert_error)?;
                source.allowance += 1;
            }
        }
        Ok(())
    })?;
    import_cursors(&tx, &data_dir.join(INDEX_FILE))?;
    verify(&tx, &legacy, &source)?;
    let turns: i64 = source.turns.values().sum();
    let from = json!({ "bytes": source.bytes, "turns": turns }).to_string();
    tx.execute(
        "INSERT INTO meta VALUES ('display_name', ?1), ('migrated_from', ?2)",
        params![display_name.unwrap_or_default(), from],
    )
    .map_err(store_error)?;
    tx.commit().map_err(store_error)?;
    Ok(write_marker(data_dir, &from))
}

// What the first read of `usage.jsonl` found, which the second read must find again.
#[derive(Default)]
struct Source {
    bytes: u64,
    turns: BTreeMap<String, i64>,
    allowance: i64,
}

// Streams `usage.jsonl`, refusing a file that is not a regular file before opening it (a pipe would
// block the open) and any line longer than the page reads. `each` receives every line with its
// newline, and the header's schema for a line after the header. Returns the header's display name.
fn read_legacy(
    legacy: &Path,
    mut each: impl FnMut(Option<u32>, &[u8]) -> Result<(), UsageFailure>,
) -> Result<Option<String>, UsageFailure> {
    if !fs::symlink_metadata(legacy).map_err(io_error)?.is_file() {
        return Err(UsageFailure::UsageFileCorrupt);
    }
    let mut reader = BufReader::new(File::open(legacy).map_err(io_error)?);
    let mut header = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .by_ref()
            .take(USAGE_LINE_MAX_BYTES as u64 + 2)
            .read_until(b'\n', &mut line)
            .map_err(io_error)?;
        if read == 0 {
            break;
        }
        if content(&line).len() > USAGE_LINE_MAX_BYTES {
            return Err(UsageFailure::UsageFileCorrupt);
        }
        match &header {
            None if content(&line).is_empty() => each(None, &line)?,
            None => {
                let parsed = parse_store_header(content(&line))?;
                each(None, &line)?;
                header = Some(parsed);
            }
            Some(parsed) => each(Some(parsed.schema), &line)?,
        }
    }
    let header = header.ok_or(UsageFailure::UsageFileCorrupt)?;
    Ok(header.display_name)
}

fn content(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

// The record on a line after the header, or None for the header itself and blank lines.
fn record(schema: Option<u32>, line: &[u8]) -> Result<Option<StoreLine>, UsageFailure> {
    let line = content(line);
    match schema {
        Some(schema) if !line.is_empty() => parse_store_line(schema, line).map(Some),
        _ => Ok(None),
    }
}

// The previous reader's cursors, so the first regenerate after the migration re-reads only the
// transcripts that changed since. An index that is missing, unreadable or an earlier reader's is a
// cache miss, as it always was, and so is one holding a value or a counter total the store cannot
// hold.
fn import_cursors(tx: &Transaction<'_>, index: &Path) -> Result<(), UsageFailure> {
    let Some(index) = fs::symlink_metadata(index)
        .ok()
        .filter(|metadata| metadata.is_file())
        .and_then(|_| fs::read(index).ok())
        .and_then(|bytes| serde_json::from_slice::<LegacyIndex>(&bytes).ok())
        .filter(|index| index.reader == INDEX_READER)
    else {
        return Ok(());
    };
    if !index_fits_store(&index) {
        return Ok(());
    }
    for (path, cursor) in &index.transcripts {
        upsert_cursor(tx, path, cursor).map_err(insert_error)?;
    }
    tx.execute(
        "INSERT INTO meta VALUES ('last_run', ?1)",
        [count(index.last_run).map_err(insert_error)?],
    )
    .map_err(insert_error)?;
    Ok(())
}

// Whether every value the import writes fits the store's integer columns, and the counters sum, as
// regenerate sums them, to a total that does too.
fn index_fits_store(index: &LegacyIndex) -> bool {
    let total = |counter: fn(&TranscriptCursor) -> u64| {
        index
            .transcripts
            .values()
            .try_fold(0u64, |sum, cursor| sum.checked_add(counter(cursor)))
    };
    let fits = |value: u64| count(value).is_ok();
    fits(index.last_run)
        && index
            .transcripts
            .values()
            .all(|cursor| fits(cursor.size) && fits(cursor.mtime_ms))
        && [
            total(|cursor| cursor.read.skipped),
            total(|cursor| cursor.read.unkeyed),
            total(|cursor| cursor.read.allowance_skipped),
        ]
        .into_iter()
        .all(|sum| sum.is_some_and(fits))
}

// The second, exact read: every source record against the stored one, before the commit.
fn verify(tx: &Transaction<'_>, legacy: &Path, source: &Source) -> Result<(), UsageFailure> {
    let mismatch = |check| UsageFailure::UsageMigrationMismatch { check };
    let mut bytes = 0;
    let mut allowance = 0;
    read_legacy(legacy, |schema, line| {
        bytes += line.len() as u64;
        match record(schema, line)? {
            None => {}
            Some(StoreLine::Turn(row)) => {
                let stored = stored_turn(tx, &row.runtime, &row.turn_id)
                    .map_err(|_| mismatch(MigrationCheck::Rows))?
                    .ok_or(mismatch(MigrationCheck::Turns))?;
                if token_counts(&stored) != token_counts(&row) {
                    return Err(mismatch(MigrationCheck::Tokens));
                }
                if cost_key(tx, &stored).map_err(store_error)?
                    != cost_key(tx, &row).map_err(store_error)?
                {
                    return Err(mismatch(MigrationCheck::Cost));
                }
                if serde_json::to_value(&stored).ok() != serde_json::to_value(&row).ok() {
                    return Err(mismatch(MigrationCheck::Rows));
                }
            }
            Some(StoreLine::Allowance(reading)) => {
                let found: i64 = tx
                    .query_row(
                        "SELECT count(*) FROM allowance_readings WHERE timestamp = ?1 \
                         AND used_percent = ?2 AND ifnull(resets_at_seconds, -1) = ifnull(?3, -1)",
                        allowance_values(&reading).map_err(store_error)?,
                        |row| row.get(0),
                    )
                    .map_err(store_error)?;
                if found != 1 {
                    return Err(mismatch(MigrationCheck::Allowance));
                }
                allowance += 1;
            }
        }
        Ok(())
    })?;
    if bytes != source.bytes {
        return Err(mismatch(MigrationCheck::Bytes));
    }
    let stored_allowance: i64 = tx
        .query_row("SELECT count(*) FROM allowance_readings", [], |row| {
            row.get(0)
        })
        .map_err(store_error)?;
    if allowance != source.allowance || stored_allowance != source.allowance {
        return Err(mismatch(MigrationCheck::Allowance));
    }
    let stored_turns: BTreeMap<String, i64> = tx
        .prepare("SELECT runtime, count(*) FROM turns GROUP BY runtime")
        .and_then(|mut counts| {
            counts
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .map_err(store_error)?;
    if stored_turns != source.turns {
        return Err(mismatch(MigrationCheck::Turns));
    }
    Ok(())
}

fn token_counts(row: &UsageRow) -> [Option<u64>; 7] {
    [
        Some(row.input_tokens),
        Some(row.output_tokens),
        row.cache_read_tokens,
        row.cache_write_5m_tokens,
        row.cache_write_1h_tokens,
        row.cache_write_tokens,
        row.thinking_tokens,
    ]
}

// A Turn's price as the Usage view sets it: on its local calendar date, from SQLite's own time zone
// conversion, and with no output when the output was not recorded. A timestamp with no date is
// priced by no one, so it compares only with another undated Turn.
#[derive(PartialEq)]
enum CostKey {
    Undated,
    Priced(u64),
    Unpriced(Option<Value>),
}

fn cost_key(tx: &Transaction<'_>, row: &UsageRow) -> rusqlite::Result<CostKey> {
    let date: Option<String> =
        tx.query_row("SELECT date(?1, 'localtime')", [&row.timestamp], |row| {
            row.get(0)
        })?;
    let Some(date) = date.as_deref().and_then(calendar_date) else {
        return Ok(CostKey::Undated);
    };
    let tokens = turn_tokens(row);
    Ok(match price_turn(&row.runtime, &row.model, date, &tokens) {
        TurnPrice::Priced(priced) => CostKey::Priced(priced.cost.to_bits()),
        TurnPrice::Unpriced(reason) => CostKey::Unpriced(serde_json::to_value(reason).ok()),
    })
}

// The counts a Turn is priced on, with no output when the output was not recorded.
pub(super) fn turn_tokens(row: &UsageRow) -> TurnTokens {
    TurnTokens {
        input: row.input_tokens,
        output: (row.output_recorded != Some(false)).then_some(row.output_tokens),
        cache_read: row.cache_read_tokens,
        cache_write_5m: row.cache_write_5m_tokens,
        cache_write_1h: row.cache_write_1h_tokens,
        cache_write_unclassified: row.cache_write_tokens,
    }
}

// SQLite's `YYYY-MM-DD`.
fn calendar_date(date: &str) -> Option<CalendarDate> {
    let mut parts = date.splitn(3, '-');
    Some(CalendarDate {
        year: parts.next()?.parse().ok()?,
        month: parts.next()?.parse().ok()?,
        day: parts.next()?.parse().ok()?,
    })
}

fn write_marker(data_dir: &Path, migrated_from: &str) -> Option<MigrationMarker> {
    // create_new refuses a temp file that is already there, so a planted link is never written
    // through.
    let temp = data_dir.join(MARKER_TEMP);
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut file| {
            file.write_all(migrated_from.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, data_dir.join(MARKER_FILE)));
    written.err().map(|_| MigrationMarker::Unwritten)
}

fn migrated_from(conn: &Connection) -> Result<Option<String>, UsageFailure> {
    meta(conn, "migrated_from")
}

pub(super) fn meta(conn: &Connection, key: &str) -> Result<Option<String>, UsageFailure> {
    match conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| {
        row.get(0)
    }) {
        Ok(value) => Ok(Some(value)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(store_error(error)),
    }
}

// SQLite holds a signed 64-bit integer: a count above i64::MAX cannot be stored as it reads.
fn count(value: u64) -> rusqlite::Result<i64> {
    i64::try_from(value).map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

fn optional_count(value: Option<u64>) -> rusqlite::Result<SqlValue> {
    Ok(match value {
        Some(value) => SqlValue::Integer(count(value)?),
        None => SqlValue::Null,
    })
}

// A closed value as its usage file string.
fn label(value: &impl Serialize) -> SqlValue {
    match serde_json::to_value(value) {
        Ok(Value::String(text)) => SqlValue::Text(text),
        _ => SqlValue::Null,
    }
}

fn optional_text(value: Option<&str>) -> SqlValue {
    value.map_or(SqlValue::Null, |text| SqlValue::Text(text.to_owned()))
}

fn turn_values(row: &UsageRow) -> rusqlite::Result<[SqlValue; 23]> {
    Ok([
        label(&row.kind),
        SqlValue::Text(row.runtime.clone()),
        SqlValue::Text(row.turn_id.clone()),
        SqlValue::Text(row.session_id.clone()),
        SqlValue::Text(row.timestamp.clone()),
        SqlValue::Text(row.model.clone()),
        SqlValue::Integer(count(row.input_tokens)?),
        SqlValue::Integer(count(row.output_tokens)?),
        row.output_recorded.map_or(SqlValue::Null, |recorded| {
            SqlValue::Integer(recorded.into())
        }),
        row.output_source.as_ref().map_or(SqlValue::Null, label),
        optional_count(row.cache_read_tokens)?,
        optional_count(row.cache_write_5m_tokens)?,
        optional_count(row.cache_write_1h_tokens)?,
        optional_count(row.cache_write_tokens)?,
        optional_count(row.thinking_tokens)?,
        label(&row.thread),
        optional_text(row.agent_type.as_deref()),
        SqlValue::Text(row.working_directory.clone()),
        optional_text(row.branch.as_deref()),
        optional_text(row.repository.as_deref()),
        label(&row.repository_rule),
        row.start_type.as_ref().map_or(SqlValue::Null, label),
        optional_text(row.codex_work_item.as_ref().map(|item| item.as_str())),
    ])
}

fn placeholders() -> String {
    (1..=TURN_COLUMNS.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

// Stores one Turn as migration reads it; a second row with its key is refused.
pub(super) fn insert_turn(tx: &Transaction<'_>, row: &UsageRow) -> rusqlite::Result<()> {
    tx.prepare(&format!("INSERT INTO turns VALUES ({})", placeholders()))?
        .execute(params_from_iter(turn_values(row)?))
        .map(drop)
}

// Replaces a stored Turn only where a column differs, so an unchanged Turn writes nothing.
fn upsert_turn_sql() -> String {
    let changed: Vec<&str> = TURN_COLUMNS
        .iter()
        .filter(|&&column| column != "runtime" && column != "turn_id")
        .copied()
        .collect();
    format!(
        "INSERT INTO turns VALUES ({}) ON CONFLICT(runtime, turn_id) DO UPDATE SET {} WHERE {}",
        placeholders(),
        changed
            .iter()
            .map(|column| format!("{column} = excluded.{column}"))
            .collect::<Vec<_>>()
            .join(", "),
        changed
            .iter()
            .map(|column| format!("turns.{column} IS NOT excluded.{column}"))
            .collect::<Vec<_>>()
            .join(" OR "),
    )
}

fn allowance_values(reading: &WeeklyAllowance) -> rusqlite::Result<[SqlValue; 3]> {
    Ok([
        SqlValue::Text(reading.timestamp.clone()),
        SqlValue::Real(reading.used_percent),
        optional_count(reading.resets_at_seconds)?,
    ])
}

// `verb` is INSERT, refusing a reading already stored, or INSERT OR IGNORE, keeping it. Returns how
// many rows it wrote.
fn insert_allowance(
    tx: &Transaction<'_>,
    reading: &WeeklyAllowance,
    verb: &str,
) -> rusqlite::Result<usize> {
    tx.prepare(&format!(
        "{verb} INTO allowance_readings VALUES (?1, ?2, ?3)"
    ))?
    .execute(allowance_values(reading)?)
}

fn upsert_cursor(
    tx: &Transaction<'_>,
    path: &str,
    cursor: &TranscriptCursor,
) -> rusqlite::Result<()> {
    let read = serde_json::to_string(&cursor.read)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
    tx.prepare(
        "INSERT INTO transcripts VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(path) DO UPDATE SET \
         reader = excluded.reader, size = excluded.size, mtime_ms = excluded.mtime_ms, \
         read = excluded.read WHERE transcripts.reader IS NOT excluded.reader \
         OR transcripts.size IS NOT excluded.size OR transcripts.mtime_ms IS NOT excluded.mtime_ms \
         OR transcripts.read IS NOT excluded.read",
    )?
    .execute(params![
        path,
        INDEX_READER,
        count(cursor.size)?,
        count(cursor.mtime_ms)?,
        read
    ])
    .map(drop)
}

// Returns how many rows it wrote, 0 for a value already stored.
fn upsert_meta(tx: &Transaction<'_>, key: &str, value: &str) -> rusqlite::Result<usize> {
    tx.prepare(
        "INSERT INTO meta VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value \
         WHERE meta.value IS NOT excluded.value",
    )?
    .execute([key, value])
}

// Saves one regenerate in one transaction, creating the objects of a store that has none. Every
// write is an upsert: a Turn or cursor changes only where it differs, and a reading already stored
// is kept. The revision rises by 1 when a Turn, a reading or the display name changed, and not for a
// cursor or the time of the run, which no figure is read from.
pub(super) fn save(conn: &mut Connection, update: &StoreUpdate<'_>) -> Result<(), UsageFailure> {
    let tx = conn.transaction().map_err(store_error)?;
    let objects: i64 = tx
        .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
        .map_err(store_error)?;
    if objects == 0 {
        tx.execute_batch(SCHEMA_SQL).map_err(store_error)?;
    }
    let mut changed = 0;
    {
        let mut upsert_turn = tx.prepare(&upsert_turn_sql()).map_err(store_error)?;
        for row in update.rows {
            changed += turn_values(row)
                .and_then(|values| upsert_turn.execute(params_from_iter(values)))
                .map_err(store_error)?;
        }
    }
    for reading in update.allowance {
        changed += insert_allowance(&tx, reading, "INSERT OR IGNORE").map_err(store_error)?;
    }
    for (path, cursor) in update.transcripts {
        upsert_cursor(&tx, path, cursor).map_err(store_error)?;
    }
    changed += upsert_meta(&tx, "display_name", update.display_name.unwrap_or_default())
        .map_err(store_error)?;
    upsert_meta(&tx, "last_run", &update.last_run.to_string()).map_err(store_error)?;
    if changed > 0 {
        let revision = stored_revision(&tx)? + 1;
        if revision > MAX_VIEW_COUNT {
            return Err(UsageFailure::UsageStoreCorrupt);
        }
        upsert_meta(&tx, "revision", &revision.to_string()).map_err(store_error)?;
    }
    tx.commit().map_err(store_error)
}

// A stored Turn as the usage file's line, checked by the rules that line is read by.
fn turn_record(row: &Row<'_>) -> rusqlite::Result<Option<Value>> {
    let mut fields = Map::new();
    for (i, column) in TURN_COLUMNS.iter().enumerate() {
        let value = match row.get::<_, SqlValue>(i)? {
            SqlValue::Null => Value::Null,
            SqlValue::Integer(number) if *column == "output_recorded" => Value::Bool(number != 0),
            SqlValue::Integer(number) => Value::from(number),
            SqlValue::Text(text) => Value::String(text),
            SqlValue::Real(_) | SqlValue::Blob(_) => return Ok(None),
        };
        // An absent start type or work item is a key the line omits.
        if value.is_null() && matches!(*column, "start_type" | "codex_work_item") {
            continue;
        }
        fields.insert(camel_case(column), value);
    }
    Ok(Some(Value::Object(fields)))
}

pub(super) fn camel_case(column: &str) -> String {
    let mut name = String::new();
    let mut upper = false;
    for character in column.chars() {
        match character {
            '_' => upper = true,
            _ if upper => {
                name.extend(character.to_uppercase());
                upper = false;
            }
            _ => name.push(character),
        }
    }
    name
}

fn turn_from(record: Option<Value>) -> Result<UsageRow, UsageFailure> {
    match record.map(|record| parse_store_line(1, record.to_string().as_bytes())) {
        Some(Ok(StoreLine::Turn(row))) => Ok(*row),
        _ => Err(UsageFailure::UsageStoreCorrupt),
    }
}

// A stored Turn selected as TURN_COLUMNS, refused wherever `turn_record` and `turn_from` refuse it and
// for a recorded flag other than 0 or 1. It writes no line and parses none, which a summary of every
// Turn has no time for.
pub(super) fn typed(row: &Row<'_>) -> Result<UsageRow, UsageFailure> {
    const CORRUPT: UsageFailure = UsageFailure::UsageStoreCorrupt;
    let text_or_null = |column: usize| {
        let value = row.get_ref(column).map_err(store_error)?;
        value.as_str_or_null().map_err(|_| CORRUPT)
    };
    let text = |column| text_or_null(column)?.ok_or(CORRUPT);
    let count_or_null = |column: usize| {
        let value = row.get_ref(column).map_err(store_error)?;
        let count = value.as_i64_or_null().map_err(|_| CORRUPT)?;
        count.map(u64::try_from).transpose().map_err(|_| CORRUPT)
    };
    let count = |column| count_or_null(column)?.ok_or(CORRUPT);
    let owned = |text: Option<&str>| text.map(str::to_owned);
    let turn = UsageRow {
        kind: word(text(0)?)?,
        runtime: text(1)?.to_owned(),
        turn_id: text(2)?.to_owned(),
        session_id: text(3)?.to_owned(),
        timestamp: text(4)?.to_owned(),
        model: text(5)?.to_owned(),
        input_tokens: count(6)?,
        output_tokens: count(7)?,
        output_recorded: match count_or_null(8)? {
            None => None,
            Some(0) => Some(false),
            Some(1) => Some(true),
            Some(_) => return Err(CORRUPT),
        },
        output_source: text_or_null(9)?.map(word).transpose()?,
        cache_read_tokens: count_or_null(10)?,
        cache_write_5m_tokens: count_or_null(11)?,
        cache_write_1h_tokens: count_or_null(12)?,
        cache_write_tokens: count_or_null(13)?,
        thinking_tokens: count_or_null(14)?,
        thread: word(text(15)?)?,
        agent_type: owned(text_or_null(16)?),
        working_directory: text(17)?.to_owned(),
        branch: owned(text_or_null(18)?),
        repository: owned(text_or_null(19)?),
        repository_rule: word(text(20)?)?,
        start_type: text_or_null(21)?.map(word).transpose()?,
        codex_work_item: text_or_null(22)?
            .map(|item| CodexWorkItem::parse(item.to_owned()).ok_or(CORRUPT))
            .transpose()?,
    };
    if !output_flags_admissible(&turn)
        || (turn.codex_work_item.is_some() && turn.runtime != RUNTIME_CODEX)
    {
        return Err(CORRUPT);
    }
    Ok(turn)
}

// A closed value from its usage file string.
fn word<'a, T: Deserialize<'a>>(text: &'a str) -> Result<T, UsageFailure> {
    T::deserialize(StrDeserializer::<WordError>::new(text))
        .map_err(|_| UsageFailure::UsageStoreCorrupt)
}

fn stored_turn(
    tx: &Transaction<'_>,
    runtime: &str,
    turn_id: &str,
) -> Result<Option<UsageRow>, UsageFailure> {
    let record = tx
        .query_row(
            &format!(
                "SELECT {} FROM turns WHERE runtime = ?1 AND turn_id = ?2",
                TURN_COLUMNS.join(", ")
            ),
            [runtime, turn_id],
            turn_record,
        )
        .map(Some)
        .or_else(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            error => Err(store_error(error)),
        })?;
    record.map(turn_from).transpose()
}

pub(super) fn allowance_from(
    row: &Row<'_>,
) -> rusqlite::Result<Result<WeeklyAllowance, UsageFailure>> {
    let record = json!({
        "kind": "weeklyAllowance",
        "runtime": "codex",
        "timestamp": row.get::<_, String>(0)?,
        "usedPercent": row.get::<_, f64>(1)?,
        "resetsAtSeconds": row.get::<_, Option<i64>>(2)?,
    });
    Ok(match parse_store_line(2, record.to_string().as_bytes()) {
        Ok(StoreLine::Allowance(reading)) => Ok(reading),
        _ => Err(UsageFailure::UsageStoreCorrupt),
    })
}

// Every Turn and allowance reading, and the cursors the current reader wrote, each checked by the
// rules the usage file's lines are read by.
pub(super) fn load(
    conn: &Connection,
) -> Result<(UsageStore, BTreeMap<String, TranscriptCursor>), UsageFailure> {
    let mut store = UsageStore::default();
    let mut turns = conn
        .prepare(&format!("SELECT {} FROM turns", TURN_COLUMNS.join(", ")))
        .map_err(store_error)?;
    for record in turns.query_map([], turn_record).map_err(store_error)? {
        let row = turn_from(record.map_err(store_error)?)?;
        store
            .turns
            .insert((row.runtime.clone(), row.turn_id.clone()), row);
    }
    let mut readings = conn
        .prepare("SELECT timestamp, used_percent, resets_at_seconds FROM allowance_readings")
        .map_err(store_error)?;
    for reading in readings
        .query_map([], allowance_from)
        .map_err(store_error)?
    {
        store
            .allowance_readings
            .insert(reading.map_err(store_error)??);
    }
    let mut cursors = BTreeMap::new();
    let mut stored = conn
        .prepare("SELECT path, size, mtime_ms, read FROM transcripts WHERE reader = ?1")
        .map_err(store_error)?;
    let rows = stored
        .query_map([INDEX_READER], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(store_error)?;
    for row in rows {
        let (path, size, mtime_ms, read) = row.map_err(store_error)?;
        let read: TranscriptRead =
            serde_json::from_str(&read).map_err(|_| UsageFailure::UsageStoreCorrupt)?;
        let unsigned = |value| u64::try_from(value).map_err(|_| UsageFailure::UsageStoreCorrupt);
        cursors.insert(
            path,
            TranscriptCursor {
                size: unsigned(size)?,
                mtime_ms: unsigned(mtime_ms)?,
                read,
            },
        );
    }
    Ok((store, cursors))
}

// The store in the usage file's format: the header, Turns by timestamp, runtime and Turn id, then
// the allowance readings in their own order, a reading without a reset before one with.
pub(super) fn write_usage_jsonl(
    conn: &Connection,
    out: &mut impl Write,
) -> Result<(), UsageFailure> {
    let readings: i64 = conn
        .query_row("SELECT count(*) FROM allowance_readings", [], |row| {
            row.get(0)
        })
        .map_err(store_error)?;
    let display_name = meta(conn, "display_name")?.filter(|name| !name.is_empty());
    out.write_all(usage_header(display_name.as_deref(), readings > 0).as_bytes())
        .map_err(io_error)?;
    let mut turns = conn
        .prepare(&format!(
            "SELECT {} FROM turns ORDER BY timestamp, runtime, turn_id",
            TURN_COLUMNS.join(", ")
        ))
        .map_err(store_error)?;
    for record in turns.query_map([], turn_record).map_err(store_error)? {
        let row = turn_from(record.map_err(store_error)?)?;
        out.write_all(json_line(&row).as_bytes())
            .map_err(io_error)?;
    }
    let mut allowance = conn
        .prepare(
            "SELECT timestamp, used_percent, resets_at_seconds FROM allowance_readings \
             ORDER BY timestamp, used_percent, resets_at_seconds",
        )
        .map_err(store_error)?;
    for reading in allowance
        .query_map([], allowance_from)
        .map_err(store_error)?
    {
        out.write_all(json_line(&reading.map_err(store_error)??).as_bytes())
            .map_err(io_error)?;
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::type_complexity)] // the tests' table of a Turn id, its edit and the check it trips
mod tests;
