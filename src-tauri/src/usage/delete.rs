// Delete usage data: removes the store, its `-wal` and `-shm`, and the telemetry spool from the app
// data folder, and nothing else. `usage.jsonl` stays as the backup and `usage-migrated.json` stays so
// the backup is never migrated again.

use super::database::{MARKER_FILE, STORE_FILE};
use super::failure::UsageFailure;
use super::single_flight;
use super::store::USAGE_FILE;

use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::telemetry::{TelemetryListener, SPOOL_FILE};
use serde::Serialize;

// What a delete removed, in the order it removed them, and what it found at the backup's path.
#[derive(Debug, PartialEq, Serialize)]
pub struct UsageDeleted {
    removed: Vec<String>,
    backup: Backup,
}

// The backup is never touched: a regular file is kept, and anything else at its path is unconfirmed.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum Backup {
    Kept { path: String },
    Missing,
    Unconfirmed { path: String },
}

pub(crate) fn delete_usage_data(
    lock: &Mutex<()>,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
) -> Result<UsageDeleted, UsageFailure> {
    delete_usage_data_with(lock, data_dir, telemetry, |path| fs::remove_file(path))
}

// `remove` removes one regular file, a test seam. A backup path with no regular
// `usage-migrated.json` refuses before anything changes, since a missing store would let
// `usage.jsonl` migrate again. The listener is closed before any removal and left closed after it,
// success or failure: only a later regenerate or Recording set to On starts it, so nothing appends
// to the spool path this run examined.
pub(crate) fn delete_usage_data_with(
    lock: &Mutex<()>,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
    remove: impl Fn(&Path) -> io::Result<()>,
) -> Result<UsageDeleted, UsageFailure> {
    single_flight(lock, || {
        let backup = backup(&data_dir.join(USAGE_FILE));
        let marked = fs::symlink_metadata(data_dir.join(MARKER_FILE))
            .is_ok_and(|metadata| metadata.is_file());
        if backup != Backup::Missing && !marked {
            return Err(UsageFailure::UsageMigrationPending);
        }
        telemetry.pause();
        let removed = remove_files(data_dir, &remove);
        telemetry.resume();
        let removed = removed?;
        // The join counts described the store and spool just removed.
        telemetry.record_join(0, 0);
        Ok(UsageDeleted { removed, backup })
    })
}

fn backup(path: &Path) -> Backup {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Backup::Kept {
            path: path.to_string_lossy().into_owned(),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Backup::Missing,
        _ => Backup::Unconfirmed {
            path: path.to_string_lossy().into_owned(),
        },
    }
}

// The main file goes first, so a store that cannot be removed keeps the log holding its committed
// rows. A file missing, or gone by its removal, is skipped; the first entry that is not a regular
// file, or that cannot be removed, stops the delete. No link is followed and no folder is removed.
fn remove_files(
    data_dir: &Path,
    remove: impl Fn(&Path) -> io::Result<()>,
) -> Result<Vec<String>, UsageFailure> {
    let wal = format!("{STORE_FILE}-wal");
    let shm = format!("{STORE_FILE}-shm");
    let mut removed = Vec::new();
    for name in [STORE_FILE, wal.as_str(), shm.as_str(), SPOOL_FILE] {
        let path = data_dir.join(name);
        let outcome = match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Ok(metadata) if !metadata.is_file() => Err("NotAFile".to_string()),
            Ok(_) => match remove(&path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                other => other.map_err(|error| format!("{:?}", error.kind())),
            },
            Err(error) => Err(format!("{:?}", error.kind())),
        };
        if let Err(error) = outcome {
            return Err(UsageFailure::UsageDeleteFailed {
                file: name.to_string(),
                error,
                removed,
            });
        }
        removed.push(name.to_string());
    }
    Ok(removed)
}

#[cfg(test)]
mod tests;
