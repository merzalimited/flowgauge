use super::*;
use crate::telemetry::TelemetryListener;
use crate::test_support::TempDir;
use crate::usage::database::{save, STORE_FILE};
use crate::usage::regenerate::regenerate;
use crate::usage::test_support::{
    expected_file, fixture_home, no_codex, path_text, regenerate_into, store_text, turn_line,
    write, SESSION,
};
use rusqlite::Connection;
use serde_json::{json, Value};

fn store(data: &Path) -> Connection {
    Connection::open(data.join(STORE_FILE)).unwrap()
}

// A refused migration leaves a store with no objects, or none at all.
fn store_is_empty(data: &Path) -> bool {
    !data.join(STORE_FILE).exists()
        || store(data)
            .query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
            == 0
}

#[test]
fn stale_reader_index_is_ignored() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    regenerate_into(&root, &home, &data, None);
    // What an earlier reader left: rows without the output keys, and cursors that still match
    // every transcript on disk.
    store(&data)
        .execute_batch(
            "UPDATE turns SET output_recorded = NULL, output_source = NULL; \
             UPDATE transcripts SET reader = 1;",
        )
        .unwrap();
    assert!(store_text(&data).contains("\"outputRecorded\":null"));

    regenerate_into(&root, &home, &data, None);
    assert_eq!(store_text(&data), expected_file(&home));
    let readers: Vec<u32> = store(&data)
        .prepare("SELECT DISTINCT reader FROM transcripts")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(readers, [5]);
}

#[test]
fn start_type_backfills_a_schema_one_store() {
    let tmp = TempDir::new("session-start-backfill");
    let home = tmp.home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let live = root
        .join("projects")
        .join("-p")
        .join(format!("{SESSION}.jsonl"));
    let removed = root.join("projects/-p/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl");
    for (path, turn, session, output) in [
        (&live, "req-live", SESSION, 12),
        (
            &removed,
            "req-removed",
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            23,
        ),
    ] {
        let mut line: Value = serde_json::from_str(&turn_line(
            turn,
            "/scratch",
            "claude-opus-5",
            json!(output),
            "2026-09-11T10:00:02.000Z",
        ))
        .unwrap();
        line["sessionId"] = json!(session);
        line["entrypoint"] = json!("claude-desktop");
        write(path, &(line.to_string() + "\n"));
    }
    let read_file = |dir: &Path| -> Vec<Value> {
        store_text(dir)
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    };
    let live_reader = || -> u32 {
        store(&data)
            .query_row(
                "SELECT reader FROM transcripts WHERE path = ?1",
                [path_text(&live)],
                |row| row.get(0),
            )
            .unwrap()
    };

    regenerate_into(&root, &home, &data, None);
    // A reader-2 store already has cursors that match the live transcript on disk.
    let mut older = read_file(&data);
    assert_eq!(older.len(), 3);
    for row in &mut older[1..] {
        row.as_object_mut().unwrap().remove("startType");
    }
    let cursors = store(&data)
        .execute(
            "UPDATE transcripts SET reader = 2, read = json_remove(read, '$.claudeSessionIds')",
            [],
        )
        .unwrap();
    assert_eq!(cursors, 2);
    store(&data)
        .execute("UPDATE turns SET start_type = NULL", [])
        .unwrap();
    assert_eq!(read_file(&data), older);
    fs::remove_file(removed).unwrap();

    assert_eq!(regenerate_into(&root, &home, &data, None).rows, 2);
    let migrated = read_file(&data);
    assert_eq!(
        migrated[0],
        json!({"kind": "header", "schema": 1, "displayName": null})
    );
    assert_eq!(migrated[1]["turnId"], json!("req-live"));
    assert_eq!(migrated[1]["inputTokens"], json!(10));
    assert_eq!(migrated[1]["outputTokens"], json!(12));
    assert_eq!(migrated[2]["turnId"], json!("req-removed"));
    assert_eq!(migrated[2]["outputTokens"], json!(23));
    let mut retained = migrated[2].clone();
    let category = retained.as_object_mut().unwrap().remove("startType");
    assert!(
        matches!(category.as_ref(), None | Some(Value::Null))
            || category == Some(json!("unattributed"))
    );
    assert_eq!(retained, older[2]);

    let fresh = tmp.0.join("fresh");
    assert_eq!(regenerate_into(&root, &home, &fresh, None).rows, 1);
    assert_eq!(read_file(&fresh), migrated[..2]);
    assert_eq!(
        migrated[1]["startType"],
        json!("desktop-app"),
        "live reader-2 Turn was not backfilled"
    );
    assert_eq!(live_reader(), 5);
}

#[test]
fn store_refuses_corrupt_file() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let original_corruptions = [
        "",
        "not json\n",
        "{\"kind\":\"turn\",\"schema\":1,\"displayName\":null}\n",
        "{\"kind\":\"header\",\"schema\":1,\"displayName\":null}\n{\"kind\":\"turn\",\"runtime\":\"claude-code\",\"turnId\":\"req_cut\n",
        "{\"kind\":\"header\",\"schema\":1,\"displayName\":null}\n{\"kind\":\"turn\",\"runtime\":\"claude-code\",\"turnId\":\"req_1\"}\n",
    ];
    let valid = expected_file(&home);
    let mut lines = valid.lines();
    let header = lines.next().unwrap();
    let valid_turn: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let invalid_categories = [
        json!("__proto__"),
        json!({"invalid": true}),
        json!({"terminal": null}),
    ]
    .map(|category| {
        let mut turn = valid_turn.clone();
        turn["startType"] = category;
        store_of(header, &turn.to_string())
    });
    for corrupt in original_corruptions
        .into_iter()
        .chain(invalid_categories.iter().map(String::as_str))
    {
        write(&data.join(USAGE_FILE), corrupt);
        let result = regenerate(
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
            result.err(),
            Some(UsageFailure::UsageFileCorrupt),
            "{corrupt:?}"
        );
        assert_eq!(
            fs::read(data.join(USAGE_FILE)).unwrap(),
            corrupt.as_bytes(),
            "the refused file is left as it was"
        );
        assert!(store_is_empty(&data), "{corrupt:?}");
    }
}

// The writer produces only four (outputRecorded, outputSource) pairs; any other pair
// contradicts itself, so it refuses the file like any other unreadable row.
#[test]
fn store_refuses_contradictory_output_flags() {
    let store = |runtime: &str, recorded: Value, source: Value| {
        let row = json!({"kind":"turn","runtime":runtime,"turnId":"req_flags","sessionId":SESSION,
            "timestamp":"2026-05-01T09:00:00.000Z","model":"claude-opus-5","inputTokens":1,
            "outputTokens":8,"outputRecorded":recorded,"outputSource":source,
            "cacheReadTokens":null,"cacheWrite5mTokens":null,"cacheWrite1hTokens":null,
            "cacheWriteTokens":null,"thinkingTokens":null,"thread":"main","agentType":null,
            "workingDirectory":"/nowhere/x","branch":null,"repository":null,
            "repositoryRule":"unattributed"});
        format!(
            "{}\n{row}\n",
            r#"{"kind":"header","schema":1,"displayName":null}"#
        )
    };
    for (runtime, recorded, source) in [
        ("claude-code", json!(false), json!("telemetry")),
        ("claude-code", json!(true), json!(null)),
        ("claude-code", json!(null), json!("transcript")),
        ("codex", json!(false), json!("transcript")),
        ("codex", json!(true), json!("telemetry")),
    ] {
        let text = store(runtime, recorded.clone(), source.clone());
        assert_eq!(
            parse_store(text.as_bytes()).err(),
            Some(UsageFailure::UsageFileCorrupt),
            "{runtime} {recorded} {source}"
        );
    }
    for (runtime, recorded, source) in [
        ("claude-code", json!(null), json!(null)),
        ("codex", json!(true), json!("transcript")),
        ("claude-code", json!(true), json!("telemetry")),
        ("claude-code", json!(false), json!("transcript")),
    ] {
        let text = store(runtime, recorded.clone(), source.clone());
        assert!(
            parse_store(text.as_bytes()).is_ok(),
            "{runtime} {recorded} {source}"
        );
    }
}

// Flowgauge never writes two rows with one (runtime, turnId), so a second one means the file
// was altered: keeping either row would pick a figure silently.
#[test]
fn store_refuses_duplicate_turn() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let row = |output: u64| {
        json!({"kind":"turn","runtime":"claude-code","turnId":"req_dup","sessionId":SESSION,
            "timestamp":"2026-05-01T09:00:00.000Z","model":"claude-opus-5","inputTokens":1,
            "outputTokens":output,"cacheReadTokens":null,"cacheWrite5mTokens":null,
            "cacheWrite1hTokens":null,"cacheWriteTokens":null,"thinkingTokens":null,
            "thread":"main","agentType":null,"workingDirectory":"/nowhere/x","branch":null,
            "repository":null,"repositoryRule":"unattributed"})
        .to_string()
    };
    let duplicated = format!(
        "{}\n{}\n{}\n",
        r#"{"kind":"header","schema":1,"displayName":null}"#,
        row(100),
        row(1)
    );
    write(&data.join(USAGE_FILE), &duplicated);
    assert_eq!(
        serde_json::to_value(
            regenerate(
                &home.join(".claude"),
                &no_codex(&home),
                &home,
                &data,
                None,
                &TelemetryListener::default(),
                write_atomically,
                save
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "usage-file-corrupt" })
    );
    assert_eq!(
        fs::read_to_string(data.join(USAGE_FILE)).unwrap(),
        duplicated
    );
    assert!(store_is_empty(&data));
}

#[test]
fn store_refuses_higher_schema() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let newer = "{\"kind\":\"header\",\"schema\":3,\"displayName\":null}\n{\"kind\":\"turn\",\"shape\":\"new\"}\n";
    write(&data.join(USAGE_FILE), newer);
    assert_eq!(
        serde_json::to_value(
            regenerate(
                &home.join(".claude"),
                &no_codex(&home),
                &home,
                &data,
                None,
                &TelemetryListener::default(),
                write_atomically,
                save
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "usage-file-schema", "schema": 3 })
    );
    assert_eq!(fs::read_to_string(data.join(USAGE_FILE)).unwrap(), newer);
    assert!(store_is_empty(&data));
}

#[test]
fn header_carries_display_name() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let expected = expected_file(&home);
    let (null_header, rows) = expected.split_once('\n').unwrap();
    assert_eq!(
        null_header,
        r#"{"kind":"header","schema":1,"displayName":null}"#
    );

    regenerate_into(&root, &home, &data, Some(" Ada's laptop "));
    assert_eq!(
        store_text(&data),
        format!(
            "{}\n{rows}",
            r#"{"kind":"header","schema":1,"displayName":"Ada's laptop"}"#
        )
    );
    // Clearing the name clears it from the file; a blank name is no name.
    regenerate_into(&root, &home, &data, Some("  "));
    assert_eq!(store_text(&data), expected);
}

// A failed write reaches the page as the io kind's name, not as text. Unix only: a folder's
// permission bits are what make it unwritable here.
#[cfg(unix)]
#[test]
fn store_write_failure_names_its_io_kind() {
    use std::os::unix::fs::PermissionsExt;

    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::set_permissions(&data, fs::Permissions::from_mode(0o555)).unwrap();
    let denied = regenerate(
        &home.join(".claude"),
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    fs::set_permissions(&data, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        serde_json::to_value(denied.unwrap_err()).unwrap(),
        json!({ "kind": "io", "error": "PermissionDenied" })
    );
}

fn store_of(header: &str, row: &str) -> String {
    format!("{header}\n{row}\n")
}
