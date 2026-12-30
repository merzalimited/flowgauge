// Delete usage data: removes the store, its `-wal` and `-shm`, and the telemetry spool from the app
// data folder, and no other file. It first writes the empty `usage-deleted`: until Regenerate is
// pressed, no log is read again and no `usage.jsonl` restored later is migrated. A successful Press
// renames that file to `usage-delete-ended`, and nothing removes it. `usage.jsonl` stays as the
// backup and `usage-migrated.json` stays so the backup is never migrated again.

use super::database::{DELETED_FILE, MARKER_FILE, STORE_FILE};
use super::failure::UsageFailure;
use super::store::USAGE_FILE;
use super::{held_or_busy, single_flight, UsageLocks};

use std::fs;
use std::io;
use std::path::Path;
use std::sync::Arc;

use crate::jira_credentials::establish_restore_block;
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
    locks: &UsageLocks,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
) -> Result<UsageDeleted, UsageFailure> {
    delete_usage_data_with(locks, data_dir, telemetry, |path| fs::remove_file(path))
}

// `remove` removes one regular file, a test seam. A running scan or read refuses the delete as busy
// before anything changes, and none starts until it ends. A backup path with no regular
// `usage-migrated.json` refuses before anything changes, since a missing store would let the next
// Regenerate migrate `usage.jsonl` again, and so does a `usage-deleted` that cannot be written and
// synced, since the delete would then go unrecorded. The listener is closed before any removal and
// left closed after it, success or failure: only a successful Press of Regenerate starts it again, so
// nothing appends to the spool path this run examined.
pub(crate) fn delete_usage_data_with(
    locks: &UsageLocks,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
    remove: impl Fn(&Path) -> io::Result<()>,
) -> Result<UsageDeleted, UsageFailure> {
    single_flight(&locks.writer, || {
        let _excluding_reads = held_or_busy(locks.access.try_write())?;
        let backup = backup(&data_dir.join(USAGE_FILE));
        let marked = fs::symlink_metadata(data_dir.join(MARKER_FILE))
            .is_ok_and(|metadata| metadata.is_file());
        if backup != Backup::Missing && !marked {
            return Err(UsageFailure::UsageMigrationPending);
        }
        // On Windows the helper needs the folder; on Unix it creates and syncs it.
        #[cfg(windows)]
        fs::create_dir_all(data_dir).map_err(|_| unrecorded())?;
        establish_restore_block(&data_dir.join(DELETED_FILE)).map_err(|_| unrecorded())?;
        telemetry.pause();
        let removed = remove_files(data_dir, &remove);
        telemetry.resume();
        let removed = removed?;
        // The join counts described the store and spool just removed.
        telemetry.record_join(0, 0);
        Ok(UsageDeleted { removed, backup })
    })
}

fn unrecorded() -> UsageFailure {
    UsageFailure::Io {
        error: "Other".to_string(),
    }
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
