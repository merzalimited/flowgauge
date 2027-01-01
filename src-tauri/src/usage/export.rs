use super::database::{
    camel_case, open_store_excluding_reads, stored_revision, write_usage_jsonl, DELETED_FILE,
    DELETE_ENDED_FILE, MARKER_FILE, STORE_FILE, TURN_COLUMNS,
};
use super::failure::UsageFailure;
use super::store::{INDEX_FILE, USAGE_FILE};
use super::summary::{selected_rows, UsageQuery};
use super::{io_error, single_flight, UsageLocks, UsageRow};

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

use crate::github::cache::LEGACY_CI_CACHE_FILE;
use crate::github::desktop_db::DB_FILE;
use crate::github::usage_list::LEGACY_USAGE_LIST_FILE;
use crate::telemetry::SPOOL_FILE;
use rusqlite::Connection;
use serde_json::Value;

pub(super) const EXPORT_FILE_NAME: &str = "flowgauge-usage.jsonl";
pub(super) const TURNS_EXPORT_FILE_NAME: &str = "flowgauge-usage-turns.csv";

// The first characters that make a spreadsheet read a cell as a formula, full-width forms included, even after leading whitespace.
const FORMULA_LEADS: [char; 11] = [
    '=', '+', '-', '@', '\t', '\r', '\n', '\u{ff1d}', '\u{ff0b}', '\u{ff0d}', '\u{ff20}',
];

// What an export writes: the store in the usage file's format, or the given Turns as CSV.
enum Content {
    UsageFile,
    Turns(Vec<UsageRow>),
}

// Writes the store in the usage file's format to the path the chooser returns.
pub(super) fn export(
    locks: &UsageLocks,
    usage_file: &Path,
    choose_target: impl FnOnce() -> Option<PathBuf>,
) -> Result<String, UsageFailure> {
    export_content(locks, usage_file, |_| Ok(Content::UsageFile), choose_target)
}

// Writes the Turns the view's figures count for `query` as CSV to the path the chooser returns. A
// store no longer at `revision`, the one those figures were read at, and an empty selection are each
// refused before the chooser is asked.
pub(super) fn export_turns(
    locks: &UsageLocks,
    usage_file: &Path,
    query: &UsageQuery,
    revision: u64,
    choose_target: impl FnOnce() -> Option<PathBuf>,
) -> Result<String, UsageFailure> {
    export_content(
        locks,
        usage_file,
        |conn| {
            if stored_revision(conn)? != revision {
                return Err(UsageFailure::UsageChanged);
            }
            let rows = selected_rows(conn, query)?;
            if rows.is_empty() {
                return Err(UsageFailure::NothingSelected);
            }
            Ok(Content::Turns(rows))
        },
        choose_target,
    )
}

// Writes `content` to the path the chooser returns; the chooser is not asked when there is no store
// or `content` fails. The store is the one in the usage file's folder, migrated first if its
// history is pending. It holds the writer, so it never exports the store a running regenerate is
// changing. A target among the app data folder's own files is refused, and the export reaches the
// target only whole, so a failed export leaves it as it was.
fn export_content(
    locks: &UsageLocks,
    usage_file: &Path,
    content: impl FnOnce(&Connection) -> Result<Content, UsageFailure>,
    choose_target: impl FnOnce() -> Option<PathBuf>,
) -> Result<String, UsageFailure> {
    single_flight(&locks.writer, || {
        let data_dir = usage_file
            .parent()
            .expect("the usage file sits in the data folder");
        let store = open_store_excluding_reads(&locks.access, data_dir, false)?
            .ok_or(UsageFailure::NoUsageFile)?;
        let content = content(&store.conn)?;
        let target = choose_target().ok_or(UsageFailure::Cancelled)?;
        let (Some(folder), Some(name)) = (target.parent(), target.file_name()) else {
            return Err(io_error(io::ErrorKind::InvalidInput.into()));
        };
        let folder = fs::canonicalize(folder).map_err(io_error)?;
        if folder == fs::canonicalize(data_dir).map_err(io_error)? && app_owned(name) {
            return Err(UsageFailure::ExportTargetReserved);
        }
        write_whole(&store.conn, &content, &folder.join(name))?;
        Ok(target.to_string_lossy().into_owned())
    })
}

// A file the app keeps in its data folder, or the temp file one is written through. Compared
// without case, since the folder may sit on a file system that ignores it.
fn app_owned(name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    let name = name.strip_suffix(".tmp").unwrap_or(&name);
    let wal = format!("{STORE_FILE}-wal");
    let shm = format!("{STORE_FILE}-shm");
    let desktop_wal = format!("{DB_FILE}-wal");
    let desktop_shm = format!("{DB_FILE}-shm");
    [
        USAGE_FILE,
        STORE_FILE,
        wal.as_str(),
        shm.as_str(),
        MARKER_FILE,
        DELETED_FILE,
        DELETE_ENDED_FILE,
        INDEX_FILE,
        SPOOL_FILE,
        DB_FILE,
        desktop_wal.as_str(),
        desktop_shm.as_str(),
        LEGACY_USAGE_LIST_FILE,
        LEGACY_CI_CACHE_FILE,
    ]
    .contains(&name)
}

// Streams the export into `<target>.part`, then renames it over the target. `create_new` refuses
// a `.part` file already there, so a file this run did not create is never written or removed.
fn write_whole(conn: &Connection, content: &Content, target: &Path) -> Result<(), UsageFailure> {
    let mut part = target.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .map_err(io_error)?;
    let written =
        stream(conn, content, file).and_then(|()| fs::rename(&part, target).map_err(io_error));
    if written.is_err() {
        // The export's failure is the one reported; a `.part` file that cannot be removed stays.
        let _ = fs::remove_file(&part);
    }
    written
}

// Closes the file once it is on disk, so the rename moves a closed, whole file.
fn stream(conn: &Connection, content: &Content, file: File) -> Result<(), UsageFailure> {
    let mut out = BufWriter::new(file);
    match content {
        Content::UsageFile => write_usage_jsonl(conn, &mut out)?,
        Content::Turns(rows) => write_turns_csv(rows, &mut out)?,
    }
    out.into_inner()
        .map_err(|error| io_error(error.into_error()))?
        .sync_all()
        .map_err(io_error)
}

// The Turns as RFC 4180 CSV with CRLF row ends and no byte-order mark: a header of the usage file's
// keys, then a row per Turn, a key the Turn's line omits an empty cell.
fn write_turns_csv(rows: &[UsageRow], out: &mut impl Write) -> Result<(), UsageFailure> {
    let keys: Vec<String> = TURN_COLUMNS
        .iter()
        .map(|column| camel_case(column))
        .collect();
    out.write_all(format!("{}\r\n", keys.join(",")).as_bytes())
        .map_err(io_error)?;
    for row in rows {
        // Strings, integers, unit enums and string-keyed maps: serialising them cannot fail.
        let line = serde_json::to_value(row).expect("a usage line serialises");
        let cells: Vec<String> = keys
            .iter()
            .map(|key| csv_cell(line.get(key).unwrap_or(&Value::Null)))
            .collect();
        out.write_all(format!("{}\r\n", cells.join(",")).as_bytes())
            .map_err(io_error)?;
    }
    Ok(())
}

// One CSV cell. A string a spreadsheet would read as a formula gets a leading `'`, so it shows as
// text; a cell holding a comma, quote, CR or LF is quoted, its quotes doubled.
fn csv_cell(value: &Value) -> String {
    let text = match value {
        Value::Null => return String::new(),
        Value::String(text)
            if text.starts_with(FORMULA_LEADS) || text.trim_start().starts_with(FORMULA_LEADS) =>
        {
            format!("'{text}")
        }
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    if text.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

#[cfg(test)]
mod tests;
