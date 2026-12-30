use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::telemetry::TelemetryListener;
use crate::test_support::TempDir;
use crate::usage::failure::UsageFailure;
use crate::usage::regenerate::regenerate;
use crate::usage::single_flight;
use crate::usage::store::write_atomically;
use crate::usage::store::{USAGE_FILE, USAGE_LINE_MAX_BYTES};
use crate::usage::test_support::{
    no_codex, regenerate_into, store_text, turn_line, write, SESSION,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};

use super::{
    insert_turn, migrate, open_store, read_snapshot, recording, save, store_ready, StoreUpdate,
};
use crate::usage::prices::{price_turn, CalendarDate, TurnPrice, TurnTokens};
use crate::usage::store::TranscriptCursor;
use crate::usage::test_support::{ready_store, view_row, UNSAFE_COUNT};
use crate::usage::{
    AllowanceKind, AllowanceRuntime, TranscriptRead, UsageLocks, UsageRow, WeeklyAllowance,
};
use rusqlite::Transaction;
use std::collections::{BTreeMap, BTreeSet};

const LEGACY: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-store/legacy.jsonl"
);
const LEGACY_INDEX: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-store/legacy-index.json"
);
const STORE_FILE: &str = "usage.sqlite3";
const MARKER_FILE: &str = "usage-migrated.json";
const MARKER_TEMP: &str = "usage-migrated.json.tmp";

// The Turn ids legacy.jsonl holds, sorted: three Claude Code, two Codex, one Antigravity.
const LEGACY_TURNS: [&str; 6] = [
    "agy-legacy-1",
    "req_legacy_opus",
    "req_legacy_placeholder",
    "req_legacy_undated",
    "turn-legacy-luna",
    "turn-legacy-unknown",
];

fn legacy() -> Vec<u8> {
    fs::read(LEGACY).unwrap()
}

// An app data folder holding pre-store history: `usage_file` as usage.jsonl beside the legacy index.
fn data_holding(tmp: &TempDir, usage_file: &[u8]) -> PathBuf {
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join(USAGE_FILE), usage_file).unwrap();
    fs::copy(LEGACY_INDEX, data.join("usage-index.json")).unwrap();
    data
}

// legacy.jsonl with `from` replaced by `to` on the one line holding `turn_id`.
fn legacy_with(turn_id: &str, from: &str, to: &str) -> Vec<u8> {
    let text = String::from_utf8(legacy()).unwrap();
    let marker = format!("\"turnId\":\"{turn_id}\"");
    let mut changed = 0;
    let lines: Vec<String> = text
        .lines()
        .map(|line| {
            if line.contains(&marker) && line.contains(from) {
                changed += 1;
                line.replacen(from, to, 1)
            } else {
                line.to_owned()
            }
        })
        .collect();
    assert_eq!(changed, 1, "the fixture holds `{from}` on {turn_id}'s line");
    format!("{}\n", lines.join("\n")).into_bytes()
}

// A home whose Claude Code folder exists but holds no transcript, so a regenerate reads no log.
fn empty_home(tmp: &TempDir) -> PathBuf {
    let home = tmp.home();
    fs::create_dir_all(home.join(".claude/projects")).unwrap();
    home
}

// What View's store open answers, opened as the usage_extent command opens it: every failure these
// tests check arises there, before the extent reads a row.
fn read(data: &Path) -> Result<(), UsageFailure> {
    single_flight(&Mutex::new(()), || {
        open_store(data)?
            .map(|_| ())
            .ok_or(UsageFailure::NoUsageFile)
    })
}

// A failure as the page receives it; success reads "ok", so a missing refusal fails the comparison.
fn wire<T>(result: Result<T, UsageFailure>) -> Value {
    match result {
        Ok(_) => json!("ok"),
        Err(failure) => serde_json::to_value(failure).unwrap(),
    }
}

// Opened read-only, so observing the store never creates or changes it.
fn open_store_file(data: &Path) -> Connection {
    Connection::open_with_flags(data.join(STORE_FILE), OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

// The objects usage.sqlite3 defines: none for an absent file or a rolled-back migration.
fn schema_objects(data: &Path) -> i64 {
    if !data.join(STORE_FILE).exists() {
        return 0;
    }
    open_store_file(data)
        .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
        .unwrap()
}

fn is_ready(data: &Path) -> bool {
    data.join(STORE_FILE).is_file()
        && open_store_file(data)
            .query_row("SELECT value FROM meta WHERE key = 'schema'", [], |row| {
                row.get::<_, String>(0)
            })
            .ok()
            .as_deref()
            == Some("1")
}

fn turn_count(data: &Path) -> i64 {
    open_store_file(data)
        .query_row("SELECT count(*) FROM turns", [], |row| row.get(0))
        .unwrap()
}

fn assert_refused_untouched(data: &Path, original: &[u8]) {
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), original);
    assert_eq!(
        schema_objects(data),
        0,
        "a refused migration leaves no store"
    );
}

// Mutations: skip migration, commit before the second pass, ignore NULL resets_at_seconds, set no WAL.
#[test]
fn migration_keeps_every_turn_allowance_and_cost() {
    let tmp = TempDir::new("store-migrate");
    let home = empty_home(&tmp);
    let data = data_holding(&tmp, &legacy());

    regenerate_into(&home.join(".claude"), &home, &data, None);

    assert!(
        data.join(STORE_FILE).is_file(),
        "the regenerate migrated the history into usage.sqlite3"
    );
    let store = open_store_file(&data);
    let per_runtime: Vec<(String, i64)> = store
        .prepare("SELECT runtime, count(*) FROM turns GROUP BY runtime ORDER BY runtime")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        per_runtime,
        [
            ("antigravity".to_owned(), 1),
            ("claude-code".to_owned(), 3),
            ("codex".to_owned(), 2)
        ]
    );
    let sums: [Option<i64>; 7] = store
        .query_row(
            "SELECT sum(input_tokens), sum(output_tokens), sum(cache_read_tokens), \
             sum(cache_write_5m_tokens), sum(cache_write_1h_tokens), sum(cache_write_tokens), \
             sum(thinking_tokens) FROM turns",
            [],
            |row| {
                Ok([
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ])
            },
        )
        .unwrap();
    // Hand sums over legacy.jsonl's six Turns, nulls left out:
    // input 1000 + 3000 + 700 + 100000 + 500 + 1500 = 106700
    // output 500 + 400 + 70 + 10000 + 50 + 2000 = 13020
    // cache read 10000 + 0 + 0 + 50000 + 0 + 10000 = 70000
    // cache write 5m 2000 + 0 + 0 = 2000; 1h 1000 + 0 + 0 = 1000; TTL-less 300; thinking 200 + 2000 = 2200
    assert_eq!(
        sums,
        [
            Some(106_700),
            Some(13_020),
            Some(70_000),
            Some(2_000),
            Some(1_000),
            Some(300),
            Some(2_200)
        ]
    );
    let placeholders: i64 = store
        .query_row(
            "SELECT count(*) FROM turns WHERE output_recorded = 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        placeholders, 1,
        "req_legacy_placeholder keeps outputRecorded false"
    );
    // Three readings, one of them without a reset; two share a timestamp and percentage.
    let allowance: (i64, i64) = store
        .query_row(
            "SELECT count(*), count(resets_at_seconds) FROM allowance_readings",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(allowance, (3, 2));
    let journal: String = store
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(journal, "wal");
    let indexes: Vec<(String, String)> = store
        .prepare(
            "SELECT name, (SELECT group_concat(name, ',') FROM \
             (SELECT name FROM pragma_index_info(sqlite_schema.name) ORDER BY seqno)) \
             FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'turns' ORDER BY name",
        )
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        indexes,
        [
            (
                "turns_branch".to_owned(),
                "repository,branch,timestamp".to_owned()
            ),
            (
                "turns_repository".to_owned(),
                "repository,timestamp".to_owned()
            ),
            ("turns_timestamp".to_owned(), "timestamp".to_owned())
        ]
    );
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), legacy());
}

// Mutation: run migration only after the folder check.
#[test]
fn pending_history_opens_with_every_folder_missing() {
    let tmp = TempDir::new("store-pending-view");
    let data = data_holding(&tmp, &legacy());

    if let Err(failure) = read(&data) {
        panic!("View failed: {}", serde_json::to_value(failure).unwrap());
    }
    let text = store_text(&data);
    let mut turn_ids: Vec<String> = text
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|record| record["kind"] == "turn")
        .map(|record| record["turnId"].as_str().unwrap().to_owned())
        .collect();
    turn_ids.sort_unstable();
    assert_eq!(turn_ids, LEGACY_TURNS);
    assert!(is_ready(&data), "the read migrated the history");
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), legacy());
}

#[test]
fn migration_refuses_a_line_over_the_cap() {
    let tmp = TempDir::new("store-line-cap");
    let padding = "x".repeat(USAGE_LINE_MAX_BYTES);
    let original = legacy_with(
        "req_legacy_placeholder",
        "\"agentType\":\"Explore\"",
        &format!("\"agentType\":\"{padding}\""),
    );
    let data = data_holding(&tmp, &original);

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-file-corrupt" }));
    assert_refused_untouched(&data, &original);
}

#[test]
fn migration_refuses_a_duplicate_turn() {
    let tmp = TempDir::new("store-duplicate");
    let mut original = legacy();
    let text = String::from_utf8(original.clone()).unwrap();
    let opus = text
        .lines()
        .find(|line| line.contains("\"turnId\":\"req_legacy_opus\""))
        .unwrap()
        .to_owned();
    original.extend_from_slice(format!("{opus}\n").as_bytes());
    let data = data_holding(&tmp, &original);

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-file-corrupt" }));
    assert_refused_untouched(&data, &original);
}

#[test]
fn migration_refuses_a_higher_schema() {
    let tmp = TempDir::new("store-higher-schema");
    let text = String::from_utf8(legacy()).unwrap();
    let original = text
        .replacen("\"schema\":2", "\"schema\":3", 1)
        .into_bytes();
    let data = data_holding(&tmp, &original);

    assert_eq!(
        wire(read(&data)),
        json!({ "kind": "usage-file-schema", "schema": 3 })
    );
    assert_refused_untouched(&data, &original);
}

// Unix only: `mkfifo` plants the pipe, and no other platform has one to plant at a file path.
// Mutation: open usage.jsonl without checking that it is a regular file.
#[cfg(unix)]
#[test]
fn migration_refuses_a_non_regular_legacy_file() {
    use std::os::unix::fs::FileTypeExt;

    let tmp = TempDir::new("store-fifo");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let pipe = data.join(USAGE_FILE);
    let c_path = std::ffi::CString::new(pipe.to_str().unwrap()).unwrap();
    // SAFETY: c_path is a valid NUL-terminated path that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

    let (sender, receiver) = std::sync::mpsc::channel();
    let reading = data.clone();
    std::thread::spawn(move || sender.send(wire(read(&reading))));
    // Opening a pipe with no writer never returns, so a read that reaches it fails here instead of hanging.
    let outcome = receiver
        .recv_timeout(std::time::Duration::from_secs(30))
        .expect("the read blocked on the pipe");

    assert_eq!(outcome, json!({ "kind": "usage-file-corrupt" }));
    assert!(fs::symlink_metadata(&pipe).unwrap().file_type().is_fifo());
    assert_eq!(schema_objects(&data), 0);
}

// Unix only: mode bits are the read-only mark, and root ignores them, so the test refuses to run as root.
// Mutation: open usage.jsonl for writing as well as reading.
#[cfg(unix)]
#[test]
fn migration_reads_a_read_only_legacy_file() {
    use std::os::unix::fs::PermissionsExt;

    // SAFETY: geteuid takes no arguments and cannot fail.
    assert_ne!(
        unsafe { libc::geteuid() },
        0,
        "permissions do not bind root, so this test cannot discriminate"
    );
    let tmp = TempDir::new("store-read-only");
    let data = data_holding(&tmp, &legacy());
    let file = data.join(USAGE_FILE);
    fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();

    if let Err(failure) = read(&data) {
        panic!("View failed: {}", serde_json::to_value(failure).unwrap());
    }

    let turns = store_text(&data)
        .lines()
        .skip(1)
        .filter(|line| serde_json::from_str::<Value>(line).unwrap()["kind"] == "turn")
        .count();
    assert_eq!(turns, LEGACY_TURNS.len());
    assert!(is_ready(&data), "the read migrated the history");
    assert_eq!(turn_count(&data), LEGACY_TURNS.len() as i64);
    assert_eq!(fs::read(&file).unwrap(), legacy());
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o444
    );
}

// Unix only: a symbolic link needs the Unix call.
// Mutation: resolve usage.jsonl through a link before checking that it is a regular file.
#[cfg(unix)]
#[test]
fn migration_refuses_a_linked_legacy_file() {
    let tmp = TempDir::new("store-symlink");
    let data = data_holding(&tmp, &legacy());
    let target = tmp.0.join("elsewhere.jsonl");
    fs::write(&target, legacy()).unwrap();
    let link = data.join(USAGE_FILE);
    fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-file-corrupt" }));
    assert_eq!(schema_objects(&data), 0);
    assert_eq!(fs::read(&target).unwrap(), legacy());
}

// Unix only: a symbolic link needs the Unix call.
// Mutations: resolve a store file through a link, or accept a store file that is not regular.
#[cfg(unix)]
#[test]
fn linked_store_files_are_refused_and_left_untouched() {
    for suffix in ["", "-wal", "-shm"] {
        let tmp = TempDir::new("store-linked-file");
        let data = data_holding(&tmp, &legacy());
        assert_eq!(wire(read(&data)), json!("ok"));
        assert!(is_ready(&data), "the first read migrated the history");

        let link = data.join(format!("{STORE_FILE}{suffix}"));
        // The store itself links to a copy of the ready store; a -wal or -shm to an empty file.
        let original = if suffix.is_empty() {
            fs::read(&link).unwrap()
        } else {
            Vec::new()
        };
        let target = tmp.0.join("elsewhere");
        fs::write(&target, &original).unwrap();
        if link.exists() {
            fs::remove_file(&link).unwrap();
        }
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert_eq!(
            wire(read(&data)),
            json!({ "kind": "usage-store-corrupt" }),
            "a linked {STORE_FILE}{suffix}"
        );
        assert_eq!(fs::read(&target).unwrap(), original);
    }
}

#[test]
fn corrupt_store_is_refused_and_left_untouched() {
    let tmp = TempDir::new("store-corrupt");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let original = "not a SQLite database\n".repeat(200).into_bytes();
    fs::write(data.join(STORE_FILE), &original).unwrap();

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-store-corrupt" }));
    assert_eq!(fs::read(data.join(STORE_FILE)).unwrap(), original);
    assert!(!data.join(format!("{STORE_FILE}-wal")).exists());
}

// A newer Flowgauge's store in rollback-journal mode: switching it to WAL would rewrite its header.
// Mutation: set WAL before classifying.
#[test]
fn newer_rollback_journal_store_is_refused_unchanged() {
    let tmp = TempDir::new("store-newer");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    {
        let newer = Connection::open(data.join(STORE_FILE)).unwrap();
        newer
            .execute_batch(
                "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID; \
                 INSERT INTO meta VALUES ('schema', '2');",
            )
            .unwrap();
    }
    let original = fs::read(data.join(STORE_FILE)).unwrap();

    assert_eq!(
        wire(read(&data)),
        json!({ "kind": "usage-store-schema", "schema": 2 })
    );
    assert_eq!(fs::read(data.join(STORE_FILE)).unwrap(), original);
    assert!(!data.join(format!("{STORE_FILE}-wal")).exists());
}

// Mutation: read an unknown value as On.
#[test]
fn unknown_recording_value_marks_the_store_corrupt() {
    let tmp = TempDir::new("store-unknown-recording");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    ready_store(&data);
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .execute(
            "UPDATE meta SET value = 'sideways' WHERE key = 'recording'",
            [],
        )
        .unwrap();

    assert_eq!(
        wire(recording(&data)),
        json!({ "kind": "usage-store-corrupt" })
    );
    assert!(!store_ready(&data));
}

// Schema 1 claimed, with a `turns` table that lacks `thinking_tokens`.
#[test]
fn wrong_shape_store_is_refused() {
    let tmp = TempDir::new("store-wrong-shape");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    {
        let wrong = Connection::open(data.join(STORE_FILE)).unwrap();
        wrong
            .execute_batch(
                "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID; \
                 INSERT INTO meta VALUES ('schema', '1'), ('recording', 'on'); \
                 CREATE TABLE turns(kind TEXT NOT NULL, runtime TEXT NOT NULL, \
                 turn_id TEXT NOT NULL, session_id TEXT NOT NULL, timestamp TEXT NOT NULL, \
                 model TEXT NOT NULL, input_tokens INTEGER NOT NULL, \
                 output_tokens INTEGER NOT NULL, output_recorded INTEGER, output_source TEXT, \
                 cache_read_tokens INTEGER, cache_write_5m_tokens INTEGER, \
                 cache_write_1h_tokens INTEGER, cache_write_tokens INTEGER, \
                 thread TEXT NOT NULL, agent_type TEXT, working_directory TEXT NOT NULL, \
                 branch TEXT, repository TEXT, repository_rule TEXT NOT NULL, start_type TEXT, \
                 codex_work_item TEXT, PRIMARY KEY (runtime, turn_id)) STRICT, WITHOUT ROWID;",
            )
            .unwrap();
    }
    let original = fs::read(data.join(STORE_FILE)).unwrap();

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-store-corrupt" }));
    assert_eq!(fs::read(data.join(STORE_FILE)).unwrap(), original);
}

// Sidecars a failed delete left behind are never reused by a fresh store.
// Mutation: drop the sidecar refusal.
#[test]
fn leftover_sidecars_without_the_store_are_refused_and_nothing_is_created() {
    let tmp = TempDir::new("store-leftover-sidecars");
    let data = data_holding(&tmp, &legacy());
    let wal = data.join(format!("{STORE_FILE}-wal"));
    fs::write(&wal, "leftover").unwrap();

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-store-corrupt" }));
    assert!(!data.join(STORE_FILE).exists());
    assert_eq!(fs::read(&wal).unwrap(), b"leftover");
}

// SQLite holds a signed 64-bit integer, so a count above i64::MAX cannot be stored as it reads.
#[test]
fn token_count_above_i64_is_refused() {
    let tmp = TempDir::new("store-above-i64");
    // i64::MAX + 1 = 9223372036854775808, still a u64.
    let original = legacy_with(
        "req_legacy_opus",
        "\"inputTokens\":1000,",
        "\"inputTokens\":9223372036854775808,",
    );
    let data = data_holding(&tmp, &original);

    assert_eq!(wire(read(&data)), json!({ "kind": "usage-file-corrupt" }));
    assert_refused_untouched(&data, &original);
}

// Without the marker, removing the store would migrate usage.jsonl again over newer history.
#[test]
fn marker_stops_remigration_after_the_store_is_removed() {
    let tmp = TempDir::new("store-marker");
    let data = data_holding(&tmp, &legacy());

    assert_eq!(wire(read(&data)), json!("ok"));
    assert!(is_ready(&data), "the first read migrated the history");
    assert!(data.join(MARKER_FILE).is_file());

    for suffix in ["", "-wal", "-shm"] {
        let path = data.join(format!("{STORE_FILE}{suffix}"));
        if path.exists() {
            fs::remove_file(path).unwrap();
        }
    }
    assert_eq!(wire(read(&data)), json!({ "kind": "no-usage-file" }));
    assert!(!data.join(STORE_FILE).exists());
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), legacy());
}

// Mutation: write the marker through a truncating open of its temp file.
#[test]
fn marker_temp_already_present_leaves_the_store_ready_and_reports_unwritten() {
    let tmp = TempDir::new("store-marker-temp");
    let home = empty_home(&tmp);
    let data = data_holding(&tmp, &legacy());
    fs::write(data.join(MARKER_TEMP), "planted").unwrap();

    let status =
        serde_json::to_value(regenerate_into(&home.join(".claude"), &home, &data, None)).unwrap();

    assert_eq!(status["migrationMarker"], json!("unwritten"));
    assert!(is_ready(&data));
    assert_eq!(turn_count(&data), 6);
    assert!(!data.join(MARKER_FILE).exists());
    assert_eq!(fs::read(data.join(MARKER_TEMP)).unwrap(), b"planted");
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), legacy());
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

// A legacy index holding a number the store cannot count is a cache miss, like any other index it
// cannot use: the migration still succeeds with every Turn, imports no cursor, and the first
// regenerate after it runs. Mutation: import the index's counters without checking they fit.
#[test]
fn migration_treats_an_index_out_of_range_as_a_cache_miss() {
    let cases: [(&str, fn(&Path, &mut Value)); 2] = [
        ("size above i64", |_, index| {
            let transcripts = index["transcripts"].as_object_mut().unwrap();
            let cursor = transcripts.values_mut().next().unwrap();
            cursor["size"] = json!(9_223_372_036_854_775_808u64);
        }),
        ("skipped sum above i64", |home, index| {
            let mut transcripts = serde_json::Map::new();
            for (folder, name) in [
                ("-p", SESSION),
                ("-q", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
            ] {
                let path = home.join(format!(".claude/projects/{folder}/{name}.jsonl"));
                write(
                    &path,
                    &(turn_line(
                        "req-a",
                        "/nowhere/x",
                        "claude-opus-5",
                        json!(10),
                        "2026-05-01T09:00:00.000Z",
                    ) + "\n"),
                );
                transcripts.insert(
                    path.to_string_lossy().into_owned(),
                    json!({
                        "size": fs::metadata(&path).unwrap().len(),
                        "mtimeMs": modified_ms(&path),
                        "skipped": i64::MAX,
                        "unkeyed": 0,
                        "turnIds": [],
                    }),
                );
            }
            index["transcripts"] = Value::Object(transcripts);
        }),
    ];
    for (name, change_index) in cases {
        let tmp = TempDir::new("store-index-out-of-range");
        let home = empty_home(&tmp);
        let data = data_holding(&tmp, &legacy());
        let mut index: Value = serde_json::from_slice(&fs::read(LEGACY_INDEX).unwrap()).unwrap();
        change_index(&home, &mut index);
        fs::write(data.join("usage-index.json"), index.to_string()).unwrap();

        assert_eq!(
            wire(read(&data)),
            json!("ok"),
            "{name}: the migration succeeds"
        );
        assert!(is_ready(&data), "{name}: the store is ready");
        assert_eq!(turn_count(&data), 6, "{name}: every Turn is present");
        assert!(
            data.join(MARKER_FILE).is_file(),
            "{name}: the marker is written"
        );
        let cursors: i64 = open_store_file(&data)
            .query_row("SELECT count(*) FROM transcripts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cursors, 0, "{name}: the index was a cache miss");
        let next = regenerate(
            &home.join(".claude"),
            &no_codex(&home),
            &home,
            &data,
            None,
            &TelemetryListener::default(),
            write_atomically,
            save,
        );
        assert_eq!(
            wire(next),
            json!("ok"),
            "{name}: the regenerate after the migration runs"
        );
    }
}

fn migrate_through(
    data: &Path,
    insert: impl FnMut(&Transaction<'_>, &UsageRow) -> rusqlite::Result<()>,
) -> Value {
    let mut store = Connection::open(data.join(STORE_FILE)).unwrap();
    wire(migrate(&mut store, data, insert))
}

// The migration seam storing `turn_id`'s row as `change` leaves it, and every other row as read.
fn changing(
    turn_id: &'static str,
    change: impl Fn(&mut UsageRow),
) -> impl FnMut(&Transaction<'_>, &UsageRow) -> rusqlite::Result<()> {
    move |tx: &Transaction<'_>, row: &UsageRow| {
        if row.turn_id != turn_id {
            return insert_turn(tx, row);
        }
        let mut changed = row.clone();
        change(&mut changed);
        insert_turn(tx, &changed)
    }
}

fn cost(price: TurnPrice) -> f64 {
    match price {
        TurnPrice::Priced(priced) => priced.cost,
        TurnPrice::Unpriced(reason) => panic!(
            "the Turn was unpriced: {}",
            serde_json::to_string(&reason).unwrap()
        ),
    }
}

fn close(actual: f64, expected: f64) -> bool {
    (actual - expected).abs() <= 1e-12
}

// req_legacy_opus prices on 2026-09-10 at claude-opus-5's rates; an unknown model is unpriced. Its
// seven token counts stay equal, so only the cost comparison can see the change.
// Mutation: skip the cost check.
#[test]
fn cost_only_mismatch_rolls_back_naming_cost() {
    let tmp = TempDir::new("store-cost-mismatch");
    let data = data_holding(&tmp, &legacy());

    let outcome = migrate_through(
        &data,
        changing("req_legacy_opus", |row| {
            row.model = "claude-unknown-9".to_owned();
        }),
    );

    assert_eq!(
        outcome,
        json!({ "kind": "usage-migration-mismatch", "check": "cost" })
    );
    assert_refused_untouched(&data, &legacy());
}

#[test]
fn token_mismatch_names_tokens() {
    let tmp = TempDir::new("store-token-mismatch");
    let data = data_holding(&tmp, &legacy());

    let outcome = migrate_through(
        &data,
        changing("req_legacy_opus", |row| row.input_tokens += 1),
    );

    assert_eq!(
        outcome,
        json!({ "kind": "usage-migration-mismatch", "check": "tokens" })
    );
    assert_refused_untouched(&data, &legacy());
}

#[test]
fn interrupted_migration_retries_cleanly() {
    let tmp = TempDir::new("store-interrupted");
    let data = data_holding(&tmp, &legacy());
    let mut inserted = 0;

    let outcome = migrate_through(&data, |tx: &Transaction<'_>, row: &UsageRow| {
        if inserted == 3 {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERRUPT),
                None,
            ));
        }
        inserted += 1;
        insert_turn(tx, row)
    });

    assert_ne!(outcome, json!("ok"));
    assert_refused_untouched(&data, &legacy());
    assert_eq!(wire(read(&data)), json!("ok"));
    assert!(is_ready(&data));
    assert_eq!(turn_count(&data), 6);
    assert_eq!(fs::read(data.join(USAGE_FILE)).unwrap(), legacy());
}

// Mutation: treat a failed marker write as a failed migration.
#[test]
fn failure_after_commit_keeps_the_committed_store() {
    let tmp = TempDir::new("store-after-commit");
    let data = data_holding(&tmp, &legacy());
    fs::write(data.join(MARKER_TEMP), "planted").unwrap();

    assert_eq!(migrate_through(&data, insert_turn), json!("ok"));
    assert!(is_ready(&data));
    assert!(!data.join(MARKER_FILE).exists());
    assert_eq!(fs::read(data.join(MARKER_TEMP)).unwrap(), b"planted");

    // A migration would refuse this file, so a reopen that succeeds kept the committed store.
    fs::write(data.join(USAGE_FILE), "not a usage file\n").unwrap();
    assert_eq!(wire(read(&data)), json!("ok"));
    assert!(is_ready(&data));
    assert_eq!(turn_count(&data), 6);
}

// The view prices a Turn on its local date and with no output once output is unrecorded
// (`price_turn`). Each case stores one row changed in a field other than its seven token
// counts, so the check the migration names shows whether the two prices matched: `cost` when they
// differ, `rows` when they agree. Every date below is the same local date from UTC-12 to UTC+14.
// Mutations: price output that was not recorded; price on a fixed date.
#[test]
fn migration_prices_a_turn_as_the_usage_view_does() {
    let opus_placeholder = |output: Option<u64>| {
        price_turn(
            "claude-code",
            "claude-opus-5",
            CalendarDate {
                year: 2026,
                month: 9,
                day: 11,
            },
            &TurnTokens {
                input: 3_000,
                output,
                cache_read: Some(0),
                cache_write_5m: Some(0),
                cache_write_1h: Some(0),
                cache_write_unclassified: None,
            },
        )
    };
    // claude-opus-5 from 2026-07-24: input $5, output $25 per million.
    // Unrecorded: 3000 x 5 / 1e6 = 0.015. Recorded 400: 0.015 + 400 x 25 / 1e6 = 0.025.
    assert!(close(cost(opus_placeholder(None)), 0.015));
    assert!(close(cost(opus_placeholder(Some(400))), 0.025));
    let luna = |month: u8, day: u8| {
        price_turn(
            "codex",
            "gpt-5.6-luna",
            CalendarDate {
                year: 2026,
                month,
                day,
            },
            &TurnTokens {
                input: 100_000,
                output: Some(10_000),
                cache_read: Some(50_000),
                cache_write_5m: None,
                cache_write_1h: None,
                cache_write_unclassified: None,
            },
        )
    };
    // gpt-5.6-luna from 2026-07-30 at 0.2 / 0.02 / 1.2 per million, a 150000-token prompt under the
    // 272000 long-context bound: 100000 x 0.2 / 1e6 + 50000 x 0.02 / 1e6 + 10000 x 1.2 / 1e6 = 0.033.
    // Before it at 1 / 0.1 / 6: 0.1 + 0.005 + 0.06 = 0.165.
    assert!(close(cost(luna(7, 30)), 0.033));
    assert!(close(cost(luna(8, 1)), 0.033));
    assert!(close(cost(luna(7, 28)), 0.165));

    let cases: [(&str, fn(&mut UsageRow), &str); 3] = [
        // Stored as recorded, the placeholder prices its 400 output tokens; the source must not.
        (
            "req_legacy_placeholder",
            |row| row.output_recorded = Some(true),
            "cost",
        ),
        // The noon-UTC cutover Turn prices at the new rate, as a Turn two days later does.
        (
            "turn-legacy-luna",
            |row| row.timestamp = "2026-08-01T12:00:00Z".to_owned(),
            "rows",
        ),
        // Before the cutover it prices at the old rate.
        (
            "turn-legacy-luna",
            |row| row.timestamp = "2026-07-28T12:00:00Z".to_owned(),
            "cost",
        ),
    ];
    for (turn_id, change, check) in cases {
        let tmp = TempDir::new("store-prices");
        let data = data_holding(&tmp, &legacy());
        assert_eq!(
            migrate_through(&data, changing(turn_id, change)),
            json!({ "kind": "usage-migration-mismatch", "check": check }),
            "{turn_id}"
        );
        assert_refused_untouched(&data, &legacy());
    }
}

// Turn `id` with `input` input tokens.
fn turn(id: &str, input: u64) -> UsageRow {
    UsageRow {
        turn_id: id.to_owned(),
        input_tokens: input,
        ..view_row("2026-05-01T09:00:00.000Z")
    }
}

// Saves `rows` and nothing else a figure is read from.
fn save_turns(conn: &mut Connection, rows: &[UsageRow]) -> Result<(), UsageFailure> {
    save(
        conn,
        &StoreUpdate {
            display_name: None,
            rows,
            allowance: &BTreeSet::new(),
            transcripts: &BTreeMap::new(),
            last_run: 0,
        },
    )
}

fn turn_ids(conn: &Connection) -> Vec<String> {
    conn.prepare("SELECT turn_id FROM turns ORDER BY turn_id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn read_revision(data: &Path) -> Result<u64, UsageFailure> {
    read_snapshot(&UsageLocks::default(), data, false, None, |_, revision| {
        Ok(revision)
    })
}

// An answer is built from several SELECTs, which a commit between them would split across two
// stores. Mutation: drop the transaction.
#[test]
fn a_read_keeps_its_snapshot_when_a_save_commits_inside_it() {
    let tmp = TempDir::new("read-snapshot");
    let data = &tmp.0;
    ready_store(data);
    let mut writer = Connection::open(data.join(STORE_FILE)).unwrap();
    save_turns(&mut writer, &[turn("req-1", 10)]).unwrap();

    let counted = read_snapshot(&UsageLocks::default(), data, true, None, |conn, _| {
        let before = turn_ids(conn).len();
        save_turns(&mut writer, &[turn("req-2", 20)])?;
        Ok((before, turn_ids(conn).len()))
    });

    assert_eq!(counted, Ok((1, 1)));
    assert_eq!(turn_count(data), 2, "the save committed");
}

// The page reads its figures again only when the revision moved. Mutation: always add 1.
#[test]
fn the_revision_rises_only_when_a_save_changes_figures() {
    let tmp = TempDir::new("store-revision");
    let data = &tmp.0;
    let mut conn = super::create_store(data).unwrap();
    let none = BTreeSet::new();
    let reading = BTreeSet::from([WeeklyAllowance {
        kind: AllowanceKind::WeeklyAllowance,
        runtime: AllowanceRuntime::Codex,
        timestamp: "2026-05-01T12:00:00Z".to_owned(),
        used_percent: 40.0,
        resets_at_seconds: None,
    }]);
    let cursors = BTreeMap::from([(
        "/logs/a.jsonl".to_owned(),
        TranscriptCursor {
            size: 1,
            mtime_ms: 1,
            read: TranscriptRead::default(),
        },
    )]);
    let no_cursors = BTreeMap::new();
    // The last case's second Turn holds a count SQLite cannot store, so its first is rolled back.
    let cases = [
        (
            "a new Turn",
            None,
            vec![turn("req-1", 10)],
            &none,
            &no_cursors,
            1,
        ),
        (
            "the same save",
            None,
            vec![turn("req-1", 10)],
            &none,
            &no_cursors,
            1,
        ),
        ("a cursor and a later run", None, vec![], &none, &cursors, 2),
        (
            "a changed Turn",
            None,
            vec![turn("req-1", 11)],
            &none,
            &cursors,
            2,
        ),
        ("a new reading", None, vec![], &reading, &cursors, 2),
        ("a new name", Some("Ada"), vec![], &reading, &cursors, 2),
        (
            "a failed save",
            Some("Ada"),
            vec![turn("req-1", 12), turn("req-2", u64::MAX)],
            &reading,
            &cursors,
            2,
        ),
    ];
    let seen = cases.map(
        |(case, display_name, rows, allowance, transcripts, last_run)| {
            let saved = save(
                &mut conn,
                &StoreUpdate {
                    display_name,
                    rows: &rows,
                    allowance,
                    transcripts,
                    last_run,
                },
            );
            assert_eq!(saved.is_err(), case == "a failed save", "{case}");
            (case, read_revision(data))
        },
    );

    assert_eq!(
        seen,
        [
            ("a new Turn", Ok(1)),
            ("the same save", Ok(1)),
            ("a cursor and a later run", Ok(1)),
            ("a changed Turn", Ok(2)),
            ("a new reading", Ok(3)),
            ("a new name", Ok(4)),
            ("a failed save", Ok(4)),
        ]
    );
}

// Mutation: default a bad value to 0.
#[test]
fn a_damaged_revision_answers_store_corrupt() {
    let tmp = TempDir::new("store-revision-damaged");
    let data = &tmp.0;
    ready_store(data);
    let conn = Connection::open(data.join(STORE_FILE)).unwrap();
    conn.execute("DELETE FROM meta WHERE key = 'revision'", [])
        .unwrap();
    assert_eq!(read_revision(data), Ok(0), "a store that records none");

    let unsafe_count = UNSAFE_COUNT.to_string();
    let damaged = ["-1", "+1", "1.5", "x", "", unsafe_count.as_str()];
    let answers = damaged.map(|value| {
        conn.execute(
            "INSERT OR REPLACE INTO meta VALUES ('revision', ?1)",
            [value],
        )
        .unwrap();
        (value, wire(read_revision(data)))
    });
    assert_eq!(
        answers,
        damaged.map(|value| (value, json!({ "kind": "usage-store-corrupt" })))
    );
}

// One more than the limit is a number the page cannot hold exactly, so the save is refused whole.
// Mutation: let the increment pass the limit.
#[test]
fn a_revision_at_its_limit_refuses_a_save_that_changes_figures() {
    const LIMIT: &str = "9007199254740991";
    let tmp = TempDir::new("store-revision-limit");
    let data = &tmp.0;
    ready_store(data);
    let mut conn = Connection::open(data.join(STORE_FILE)).unwrap();
    save_turns(&mut conn, &[turn("req-1", 10)]).unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO meta VALUES ('revision', ?1)",
        [LIMIT],
    )
    .unwrap();
    let stored = |conn: &Connection| {
        let revision: String = conn
            .query_row("SELECT value FROM meta WHERE key = 'revision'", [], |row| {
                row.get(0)
            })
            .unwrap();
        (turn_ids(conn), revision)
    };
    let unchanged = (vec!["req-1".to_owned()], LIMIT.to_owned());

    assert_eq!(
        wire(save_turns(&mut conn, &[turn("req-2", 20)])),
        json!({ "kind": "usage-store-corrupt" })
    );
    assert_eq!(stored(&conn), unchanged);

    assert_eq!(save_turns(&mut conn, &[turn("req-1", 10)]), Ok(()));
    assert_eq!(stored(&conn), unchanged);
}

// existing behaviour: rows a crash left in the `-wal` file are part of the store.
// Mutation: open the store with `immutable=1`.
#[test]
fn a_store_with_an_unmerged_wal_is_read_in_full() {
    let tmp = TempDir::new("store-unmerged-wal");
    let data = &tmp.0;
    ready_store(data);
    // Held open with checkpoints off, so the committed Turns stay in the -wal file alone.
    let mut held = Connection::open(data.join(STORE_FILE)).unwrap();
    held.query_row("PRAGMA wal_autocheckpoint = 0", [], |_| Ok(()))
        .unwrap();
    save_turns(&mut held, &[turn("req-1", 10), turn("req-2", 20)]).unwrap();
    let wal = data.join(format!("{STORE_FILE}-wal"));
    assert!(fs::metadata(wal).unwrap().len() > 0);

    assert_eq!(
        read_snapshot(&UsageLocks::default(), data, true, None, |conn, _| Ok(
            turn_ids(conn)
        )),
        Ok(vec!["req-1".to_owned(), "req-2".to_owned()])
    );
}
