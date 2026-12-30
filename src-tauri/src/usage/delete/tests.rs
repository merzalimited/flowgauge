use super::*;
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::telemetry::TelemetryListener;
use crate::test_support::TempDir;
use crate::usage::database::{read_snapshot, save};
use crate::usage::failure::UsageFailure;
use crate::usage::regenerate::RegenerateTrigger;
use crate::usage::test_support::{
    add_transcript, path_text, reads, ready_store, regenerate_into, regenerate_with_writer,
    stored_revision, turns_read,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::json;

// A delete through the real removal, with its own lock and an idle listener.
fn delete(data_dir: &Path) -> Result<UsageDeleted, UsageFailure> {
    delete_usage_data(
        &UsageLocks::default(),
        data_dir,
        &Arc::new(TelemetryListener::default()),
    )
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|name| name.to_string()).collect()
}

// Every file under `dir` with its bytes, keyed by its path relative to `dir`.
fn snapshot(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut folders = vec![dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else {
                let bytes = fs::read(&path).unwrap();
                files.insert(path.strip_prefix(dir).unwrap().to_path_buf(), bytes);
            }
        }
    }
    files
}

// Mutation: add `MARKER_FILE` to the set.
#[test]
fn deletes_the_store_with_its_wal_and_shm_and_the_spool_and_keeps_every_other_file() {
    let tmp = TempDir::new("delete-keeps-others");
    let data = &tmp.0;
    for name in [
        "usage.sqlite3",
        "usage.sqlite3-wal",
        "usage.sqlite3-shm",
        "usage-telemetry.jsonl",
        "usage.jsonl",
        "usage-migrated.json",
        "usage-index.json",
        "usage.jsonl.tmp",
        "usage-migrated.json.tmp",
        "github-usage-pull-request-list.json",
        "notes.txt",
    ] {
        fs::write(data.join(name), name).unwrap();
    }
    fs::create_dir(data.join("keep")).unwrap();
    fs::write(data.join("keep").join("kept.txt"), "kept").unwrap();
    let mut expected = snapshot(data);
    for name in [
        "usage.sqlite3",
        "usage.sqlite3-wal",
        "usage.sqlite3-shm",
        "usage-telemetry.jsonl",
    ] {
        expected.remove(Path::new(name)).unwrap();
    }
    expected.insert(PathBuf::from("usage-deleted"), Vec::new());

    let answer = delete(data).unwrap();

    assert_eq!(
        serde_json::to_value(answer).unwrap(),
        json!({
            "removed": [
                "usage.sqlite3",
                "usage.sqlite3-wal",
                "usage.sqlite3-shm",
                "usage-telemetry.jsonl"
            ],
            "backup": { "state": "kept", "path": path_text(&data.join("usage.jsonl")) }
        })
    );
    assert_eq!(snapshot(data), expected);
}

// Mutation: treat NotFound as a failure.
#[test]
fn a_missing_file_is_skipped_and_never_reported_removed() {
    let tmp = TempDir::new("delete-missing");
    fs::write(tmp.0.join("usage.sqlite3"), "store").unwrap();

    assert_eq!(
        delete(&tmp.0),
        Ok(UsageDeleted {
            removed: names(&["usage.sqlite3"]),
            backup: Backup::Missing,
        })
    );
    assert!(!tmp.0.join("usage.sqlite3").exists());
    assert_eq!(
        delete(&tmp.0.join("absent")),
        Ok(UsageDeleted {
            removed: Vec::new(),
            backup: Backup::Missing,
        })
    );
}

// The main file goes first, so a store that stays keeps the log holding its committed rows.
// Mutations: remove the sidecars before the main file; launch the listener after a failure.
#[test]
fn a_main_file_that_cannot_be_removed_keeps_its_log_and_every_file_after_it() {
    let tmp = TempDir::new("delete-main-held");
    let data = &tmp.0;
    ready_store(data);
    // Held open with checkpoints off, so the committed row stays in the -wal file alone.
    let held = Connection::open(data.join("usage.sqlite3")).unwrap();
    held.query_row("PRAGMA wal_autocheckpoint = 0", [], |_| Ok(()))
        .unwrap();
    held.execute(
        "INSERT INTO meta(key, value) VALUES ('wal-probe', 'kept')",
        [],
    )
    .unwrap();
    fs::write(data.join("usage-migrated.json"), "marker").unwrap();
    fs::write(data.join("usage.jsonl"), "backup").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(data.join("usage.jsonl"), data.join("usage-telemetry.jsonl"))
        .unwrap();
    let wal = fs::read(data.join("usage.sqlite3-wal")).unwrap();
    let telemetry = Arc::new(TelemetryListener::default());

    let answer = delete_usage_data_with(&UsageLocks::default(), data, &telemetry, |path: &Path| {
        if path.file_name() == Some(OsStr::new("usage.sqlite3")) {
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        } else {
            fs::remove_file(path)
        }
    });

    assert_eq!(
        answer,
        Err(UsageFailure::UsageDeleteFailed {
            file: "usage.sqlite3".to_string(),
            error: "PermissionDenied".to_string(),
            removed: Vec::new(),
        })
    );
    for name in ["usage.sqlite3", "usage.sqlite3-wal", "usage.sqlite3-shm"] {
        assert!(
            fs::symlink_metadata(data.join(name)).is_ok(),
            "{name} is still there"
        );
    }
    assert_eq!(fs::read(data.join("usage.sqlite3-wal")).unwrap(), wal);
    let fresh =
        Connection::open_with_flags(data.join("usage.sqlite3"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let probe: String = fresh
        .query_row(
            "SELECT value FROM meta WHERE key = 'wal-probe'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(probe, "kept");
    #[cfg(unix)]
    assert_eq!(
        fs::read_link(data.join("usage-telemetry.jsonl")).unwrap(),
        data.join("usage.jsonl")
    );
    assert_eq!(fs::read(data.join("usage.jsonl")).unwrap(), b"backup");
    let status = serde_json::to_value(telemetry.status()).unwrap();
    assert_eq!(
        (status["listening"].clone(), status["reason"].clone()),
        (json!(false), json!("usage-file-off"))
    );
}

// No mutation of its own: test 5 runs the non-regular-entry mutation.
#[test]
fn a_folder_at_a_named_path_is_kept_whole_and_named() {
    let tmp = TempDir::new("delete-folder");
    let data = &tmp.0;
    fs::write(data.join("usage.sqlite3"), "store").unwrap();
    fs::write(data.join("usage.sqlite3-wal"), "wal").unwrap();
    fs::create_dir(data.join("usage.sqlite3-shm")).unwrap();
    fs::write(data.join("usage.sqlite3-shm").join("inside.txt"), "inside").unwrap();
    fs::write(data.join("usage-telemetry.jsonl"), "spool").unwrap();

    assert_eq!(
        delete(data),
        Err(UsageFailure::UsageDeleteFailed {
            file: "usage.sqlite3-shm".to_string(),
            error: "NotAFile".to_string(),
            removed: names(&["usage.sqlite3", "usage.sqlite3-wal"]),
        })
    );
    assert!(!data.join("usage.sqlite3").exists());
    assert!(!data.join("usage.sqlite3-wal").exists());
    assert_eq!(
        fs::read(data.join("usage.sqlite3-shm").join("inside.txt")).unwrap(),
        b"inside"
    );
    assert_eq!(
        fs::read(data.join("usage-telemetry.jsonl")).unwrap(),
        b"spool"
    );
}

// Mutation: drop the `is_file` check.
#[cfg(unix)]
#[test]
fn a_link_at_a_named_path_is_named_and_its_target_is_untouched() {
    let tmp = TempDir::new("delete-link");
    let data = tmp.0.join("data");
    fs::create_dir(&data).unwrap();
    let target = tmp.0.join("outside.jsonl");
    fs::write(&target, "outside").unwrap();
    std::os::unix::fs::symlink(&target, data.join("usage-telemetry.jsonl")).unwrap();

    assert_eq!(
        delete(&data),
        Err(UsageFailure::UsageDeleteFailed {
            file: "usage-telemetry.jsonl".to_string(),
            error: "NotAFile".to_string(),
            removed: Vec::new(),
        })
    );
    assert_eq!(
        fs::read_link(data.join("usage-telemetry.jsonl")).unwrap(),
        target
    );
    assert_eq!(fs::read(&target).unwrap(), b"outside");
}

// A store with no `migrated_from` is never marked, so usage.jsonl would be read back in later.
// Mutation: drop the pending-migration check.
#[test]
fn a_pending_migration_refuses_and_removes_nothing() {
    let tmp = TempDir::new("delete-pending");
    let data = &tmp.0;
    ready_store(data);
    fs::write(data.join("usage.jsonl"), "backup").unwrap();
    let before = snapshot(data);

    assert_eq!(delete(data), Err(UsageFailure::UsageMigrationPending));
    assert_eq!(snapshot(data), before);
}

// Mutation: treat any metadata as `kept`.
#[test]
fn a_backup_that_is_not_a_plain_file_is_left_alone_and_reported_unconfirmed() {
    let tmp = TempDir::new("delete-backup-folder");
    let data = &tmp.0;
    fs::write(data.join("usage-migrated.json"), "marker").unwrap();
    fs::create_dir(data.join("usage.jsonl")).unwrap();
    fs::write(data.join("usage.jsonl").join("inside.jsonl"), "inside").unwrap();

    assert_eq!(
        delete(data),
        Ok(UsageDeleted {
            removed: Vec::new(),
            backup: Backup::Unconfirmed {
                path: path_text(&data.join("usage.jsonl")),
            },
        })
    );
    assert_eq!(
        fs::read(data.join("usage.jsonl").join("inside.jsonl")).unwrap(),
        b"inside"
    );
}

// A marker that is not a plain file does not prove the backup was moved into the store.
// Mutation: count any entry at the marker's path as the marker.
#[test]
fn a_marker_that_is_not_a_plain_file_refuses_and_removes_nothing() {
    let tmp = TempDir::new("delete-marker-folder");
    let data = &tmp.0;
    ready_store(data);
    fs::write(data.join("usage.jsonl"), "backup").unwrap();
    fs::create_dir(data.join("usage-migrated.json")).unwrap();
    fs::write(
        data.join("usage-migrated.json").join("inside.txt"),
        "inside",
    )
    .unwrap();
    fs::write(data.join("usage-telemetry.jsonl"), "spool").unwrap();
    let before = snapshot(data);

    assert_eq!(delete(data), Err(UsageFailure::UsageMigrationPending));
    assert_eq!(snapshot(data), before);
}

// Mutation: report a file another program already removed as a failure.
#[test]
fn a_file_gone_before_its_removal_is_skipped_and_the_rest_are_deleted() {
    let tmp = TempDir::new("delete-gone-before-removal");
    let data = &tmp.0;
    for name in [
        "usage.sqlite3",
        "usage.sqlite3-wal",
        "usage.sqlite3-shm",
        "usage-telemetry.jsonl",
        "usage.jsonl",
        "usage-migrated.json",
    ] {
        fs::write(data.join(name), name).unwrap();
    }

    let answer = delete_usage_data_with(
        &UsageLocks::default(),
        data,
        &Arc::new(TelemetryListener::default()),
        |path: &Path| {
            fs::remove_file(path)?;
            if path.file_name() == Some(OsStr::new("usage.sqlite3-wal")) {
                Err(io::Error::from(io::ErrorKind::NotFound))
            } else {
                Ok(())
            }
        },
    );

    assert_eq!(
        answer,
        Ok(UsageDeleted {
            removed: names(&[
                "usage.sqlite3",
                "usage.sqlite3-shm",
                "usage-telemetry.jsonl"
            ]),
            backup: Backup::Kept {
                path: path_text(&data.join("usage.jsonl")),
            },
        })
    );
    for name in [
        "usage.sqlite3",
        "usage.sqlite3-wal",
        "usage.sqlite3-shm",
        "usage-telemetry.jsonl",
    ] {
        assert!(!data.join(name).exists(), "{name} is gone");
    }
    assert!(data.join("usage.jsonl").exists());
    assert!(data.join("usage-migrated.json").exists());
}

// Mutation: run the removal outside `single_flight`.
#[test]
fn a_delete_while_the_lock_is_held_answers_busy_and_removes_nothing() {
    let tmp = TempDir::new("delete-busy");
    let data = &tmp.0;
    ready_store(data);
    fs::write(data.join("usage-telemetry.jsonl"), "spool").unwrap();
    let before = snapshot(data);
    let locks = UsageLocks::default();
    let _running = locks.writer.lock().unwrap();

    let answer = delete_usage_data(&locks, data, &Arc::new(TelemetryListener::default()));

    assert_eq!(
        serde_json::to_value(answer.unwrap_err()).unwrap(),
        json!({ "kind": "busy" })
    );
    assert_eq!(snapshot(data), before);
}

// A delete that cannot record itself would let a later open of Usage read the logs again.
// Mutation: write the marker after the removal.
#[test]
fn a_delete_that_cannot_record_itself_removes_nothing() {
    let tmp = TempDir::new("delete-unrecorded");
    let data = &tmp.0;
    ready_store(data);
    fs::write(data.join("usage-telemetry.jsonl"), "spool").unwrap();
    fs::create_dir(data.join("usage-deleted")).unwrap();
    fs::write(data.join("usage-deleted").join("inside.txt"), "inside").unwrap();
    let before = snapshot(data);
    let telemetry = Arc::new(TelemetryListener::default());
    let status = serde_json::to_value(telemetry.status()).unwrap();

    let answer = delete_usage_data(&UsageLocks::default(), data, &telemetry);

    assert_eq!(
        answer.map_err(|error| serde_json::to_value(error).unwrap()),
        Err(json!({ "kind": "io", "error": "Other" }))
    );
    assert_eq!(snapshot(data), before);
    assert_eq!(serde_json::to_value(telemetry.status()).unwrap(), status);
}

// Two listeners, since either half of the pause and resume around a removal shows in one of them:
// a pause in the idle one, a resume in the paused one. Mutation: drop `try_write`.
#[test]
fn a_delete_during_a_read_answers_busy_and_changes_nothing() {
    let tmp = TempDir::new("delete-during-read");
    let data = &tmp.0;
    ready_store(data);
    fs::write(data.join("usage-telemetry.jsonl"), "spool").unwrap();
    let locks = UsageLocks::default();
    let idle = Arc::new(TelemetryListener::default());
    let paused = Arc::new(TelemetryListener::default());
    paused.pause();

    for telemetry in [idle, paused] {
        telemetry.record_join(3, 2);
        let status = serde_json::to_value(telemetry.status()).unwrap();
        let (answer, before, after) = read_snapshot(&locks, data, true, None, |_, _| {
            let before = snapshot(data);
            let answer = delete_usage_data(&locks, data, &telemetry);
            Ok((answer, before, snapshot(data)))
        })
        .expect("the read answers");

        assert_eq!(
            answer.map_err(|error| serde_json::to_value(error).unwrap()),
            Err(json!({ "kind": "busy" }))
        );
        assert_eq!(after, before);
        assert_eq!(serde_json::to_value(telemetry.status()).unwrap(), status);
    }
}

// Mutation: drop `try_write`.
#[test]
fn a_read_during_a_delete_answers_busy() {
    let tmp = TempDir::new("read-during-delete");
    let data = &tmp.0;
    ready_store(data);
    let locks = UsageLocks::default();
    let revision = stored_revision(&data.join(USAGE_FILE));
    let during = std::cell::RefCell::new(Vec::new());

    delete_usage_data_with(
        &locks,
        data,
        &Arc::new(TelemetryListener::default()),
        |path: &Path| {
            during
                .borrow_mut()
                .push(turns_read(&reads(&locks, data, revision)));
            fs::remove_file(path)
        },
    )
    .expect("the delete succeeds");

    let during = during.into_inner();
    assert!(!during.is_empty(), "the delete removed the store");
    let busy = json!({ "kind": "busy" });
    for answers in during {
        assert_eq!(answers, [busy.clone(), busy.clone(), busy.clone()]);
    }
}

// A save after the delete would bring the deleted usage back. Mutation: the delete takes only
// `access`.
#[test]
fn a_delete_during_a_scan_answers_busy_and_the_save_survives() {
    let tmp = TempDir::new("delete-during-scan");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let locks = UsageLocks::default();
    add_transcript(&home, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "req-1");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    add_transcript(&home, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", "req-2");

    let mut answer = None;
    regenerate_with_writer(
        &locks,
        &home,
        &data,
        RegenerateTrigger::Launch,
        |conn, update| {
            answer = Some(delete_usage_data(
                &locks,
                &data,
                &Arc::new(TelemetryListener::default()),
            ));
            save(conn, update)
        },
    )
    .expect("the regenerate succeeds");

    assert_eq!(
        answer
            .expect("the regenerate reached its save")
            .map_err(|error| serde_json::to_value(error).unwrap()),
        Err(json!({ "kind": "busy" }))
    );
    assert!(!data.join("usage-deleted").exists());
    let revision = stored_revision(&data.join(USAGE_FILE));
    assert_eq!(
        turns_read(&reads(&locks, &data, revision)),
        [json!(2), json!(2), json!(2)]
    );
}
