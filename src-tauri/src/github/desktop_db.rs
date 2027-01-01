// The database both at-rest GitHub caches live in: `desktop.sqlite3` in the app data folder, one
// row per cache holding its payload whole. Each cache owns its payload's format and validation.
//
// Every operation connects, works and closes, and every write is one transaction. The database is
// never deleted here, and one a newer version of the app wrote is left alone.
//
// An earlier version kept each cache in a JSON file beside the database. The transaction that
// creates the table for a read or a save imports them, so they are imported at most once.

use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

use rusqlite::{params, Connection, ErrorCode, OpenFlags, OptionalExtension, TransactionBehavior};

use super::{cache, usage_list};

pub(crate) const DB_FILE: &str = "desktop.sqlite3";
const VERSION: i64 = 1;
const SCHEMA: &str = "CREATE TABLE github_cache(
  name TEXT PRIMARY KEY CHECK (name IN ('ci', 'usage_list')),
  payload BLOB NOT NULL
) STRICT;";
// How long a statement waits while another program holds the database.
const BUSY_WAIT: Duration = Duration::from_millis(250);

// Why saved data could not be used.
#[derive(Clone, Copy, Debug)]
pub(super) enum SavedIssue {
    // A payload this app could not have written, in a healthy database: ignored, and replaced at
    // the next save.
    Corrupt,
    // Another program is holding the database.
    Busy,
    // The database could not be opened, read or written, or a newer version of the app wrote it.
    Unreadable,
}

impl SavedIssue {
    // The word the diagnostics log names it by.
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Corrupt => "corrupt",
            Self::Busy => "busy",
            Self::Unreadable => "unreadable",
        }
    }
}

impl From<rusqlite::Error> for SavedIssue {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            _ => Self::Unreadable,
        }
    }
}

impl From<io::Error> for SavedIssue {
    fn from(_: io::Error) -> Self {
        Self::Unreadable
    }
}

// The folder and the file are created when missing, the file owner-only on unix, which SQLite gives
// its -wal and -shm files too; on Windows the per-user app data folder's access list is what keeps
// it private. An existing file keeps its mode. The version is checked before anything that could
// write to the file.
fn connect(path: &Path) -> Result<Connection, SavedIssue> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    match options.open(path) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e.into()),
        _ => {}
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(BUSY_WAIT)?;
    // What a save or a clear removes is overwritten, not only unlinked.
    conn.pragma_update(None, "secure_delete", true)?;
    version(&conn)?;
    require_wal(&conn)?;
    Ok(conn)
}

// 0 for a database with no table yet; any version this app does not know is refused.
fn version(conn: &Connection) -> Result<i64, SavedIssue> {
    let version = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if (0..=VERSION).contains(&version) {
        Ok(version)
    } else {
        Err(SavedIssue::Unreadable)
    }
}

// SQLite answers the request with the mode in force, which is another one where it cannot use WAL.
fn require_wal(conn: &Connection) -> Result<(), SavedIssue> {
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if mode == "wal" {
        Ok(())
    } else {
        Err(SavedIssue::Unreadable)
    }
}

// Called inside a write transaction, so the version read here is the one the table is created under.
// True when this call created it.
fn create_if_new(conn: &Connection) -> Result<bool, SavedIssue> {
    let new = version(conn)? == 0;
    if new {
        conn.execute_batch(SCHEMA)?;
        conn.pragma_update(None, "user_version", VERSION)?;
    }
    Ok(new)
}

// Copies each valid legacy file beside the database into its row as it is. The files stay, and one
// that is missing or cannot be used is skipped.
fn import_legacy(conn: &Connection, path: &Path) -> Result<(), SavedIssue> {
    for (name, seed) in [
        (cache::ROW, cache::legacy_seed(path)),
        (usage_list::ROW, usage_list::legacy_seed(path)),
    ] {
        if let Some(bytes) = seed {
            conn.execute(
                "INSERT INTO github_cache(name, payload) VALUES (?1, ?2)",
                params![name, bytes],
            )?;
        }
    }
    Ok(())
}

// Whichever open first gets a database with no table imports the legacy files, in the transaction
// that creates it. Success means the import is over, not that there was a file to import.
pub(super) fn open(path: &Path) -> Result<Connection, SavedIssue> {
    let mut conn = connect(path)?;
    if version(&conn)? == 0 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if create_if_new(&tx)? {
            import_legacy(&tx, path)?;
        }
        tx.commit()?;
    }
    Ok(conn)
}

// The payload saved under `name`. One longer than `max` bytes is Corrupt and never loaded.
fn payload(conn: &Connection, name: &str, max: u64) -> Result<Option<Vec<u8>>, SavedIssue> {
    conn.query_row(
        "SELECT CASE WHEN length(payload) <= ?2 THEN payload END FROM github_cache WHERE name = ?1",
        params![name, max as i64],
        |row| row.get::<_, Option<Vec<u8>>>(0),
    )
    .optional()?
    .map(|payload| payload.ok_or(SavedIssue::Corrupt))
    .transpose()
}

// The same read, with a payload longer than `max` bytes as None.
fn usable_payload(conn: &Connection, name: &str, max: u64) -> Result<Option<Vec<u8>>, SavedIssue> {
    match payload(conn, name, max) {
        Err(SavedIssue::Corrupt) => Ok(None),
        saved => saved,
    }
}

// None when nothing is saved under `name`.
pub(super) fn load(path: &Path, name: &str, max: u64) -> Result<Option<Vec<u8>>, SavedIssue> {
    payload(&open(path)?, name, max)
}

// Replaces the payload saved under `name` with what `f` makes of it as it is now, or deletes the row
// when `f` returns None. A payload longer than `max` bytes reaches `f` as None.
pub(super) fn update(
    path: &Path,
    name: &str,
    max: u64,
    f: impl FnOnce(Option<Vec<u8>>) -> Option<Vec<u8>>,
) -> Result<(), SavedIssue> {
    let mut conn = open(path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match f(usable_payload(&tx, name, max)?) {
        Some(bytes) => tx.execute(
            "INSERT OR REPLACE INTO github_cache(name, payload) VALUES (?1, ?2)",
            params![name, bytes],
        )?,
        None => tx.execute("DELETE FROM github_cache WHERE name = ?1", [name])?,
    };
    tx.commit()?;
    Ok(())
}

// A sign-in's clear: only what `login` saved stays. A row another login saved, or one whose payload
// this app could not have written, goes, and both are judged in one transaction.
pub(super) fn clear_others(path: &Path, login: &str) -> Result<(), SavedIssue> {
    type PayloadLogin = fn(&[u8]) -> Option<String>;
    let caches: [(&str, u64, PayloadLogin); 2] = [
        (cache::ROW, cache::MAX_PAYLOAD_BYTES, cache::payload_login),
        (
            usage_list::ROW,
            usage_list::MAX_PAYLOAD_BYTES,
            usage_list::payload_login,
        ),
    ];
    let mut conn = open(path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for (name, max, payload_login) in caches {
        let saved_under = usable_payload(&tx, name, max)?.and_then(|bytes| payload_login(&bytes));
        if saved_under.as_deref() != Some(login) {
            tx.execute("DELETE FROM github_cache WHERE name = ?1", [name])?;
        }
    }
    tx.commit()?;
    Ok(())
}

// Disconnect's clear: both rows go in one transaction. On a database with no table it creates the
// table without importing, so a legacy file Disconnect could not delete is never imported.
pub(super) fn clear_all(path: &Path) -> Result<(), SavedIssue> {
    let mut conn = connect(path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    create_if_new(&tx)?;
    tx.execute("DELETE FROM github_cache", [])?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests;
