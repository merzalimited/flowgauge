use super::*;
use std::sync::{Arc, RwLock, TryLockError};

use crate::test_support::TempDir;
use crate::usage::database::{open_store, recording, save, RecordingState, STORE_FILE};
use crate::usage::discovery::file_name;
use crate::usage::store::{write_atomically, INDEX_FILE, USAGE_FILE};
use crate::usage::test_support::{
    antigravity_home, copy_tree, counts, expected_file, expected_fixture, fixture_home,
    ledger_folder, no_codex, path_text, pause_recording, regenerate_into, rollout_json,
    session_meta_json, store_text, token_count_json, turn_context_json, turn_line,
    with_stop_reason, write, write_rollout, write_summaries, Summaries, SESSION, TOKEN_SESSION,
};
use serde_json::{json, Value};

const MAIN_SESSION: &str =
    "projects/-__HOME__-flowgauge/11111111-1111-4111-8111-111111111111.jsonl";
const CODEX_PARENT: &str =
    "sessions/2026/09/10/rollout-2026-09-10T11-00-00-019a3c00-0b0b-7b0b-8b0b-00000000000b.jsonl";
const CODEX_FORK: &str =
    "sessions/2026/09/10/rollout-2026-09-10T12-00-00-019a3c00-0c0c-7c0c-8c0c-00000000000c.jsonl";

fn regenerate_both(
    claude_root: &Path,
    codex_root: &Path,
    home: &Path,
    data_dir: &Path,
) -> UsageStatus {
    regenerate(
        claude_root,
        codex_root,
        home,
        data_dir,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    )
    .expect("regenerate succeeds")
}

#[test]
fn weekly_allowance_survives_regeneration() {
    let tmp = TempDir::new("weekly-allowance");
    let home = tmp.home();
    let claude = home.join(".claude");
    let codex = home.join(".codex");
    let sessions = codex.join("sessions");
    let data = tmp.0.join("data");
    let session = "019a3c00-bbbb-7bbb-8bbb-000000000007";
    let first_at = "2026-09-11T10:00:02.000Z";
    let legacy_at = "2026-09-11T10:00:03.000Z";
    let second_at = "2026-09-11T10:00:05.000Z";
    let sibling_at = "2026-09-11T10:00:05.500Z";
    let over_cap_at = format!("2026-09-11T10:00:03.{}Z", "1".repeat(1_048_576));
    let initial_turn = [
        turn_context_json("existing"),
        token_count_json(Some("2026-09-11T10:00:04.000Z"), 31),
    ];
    let rollout = write_rollout(
        &sessions,
        session,
        &[
            session_meta_json(session),
            initial_turn[0].clone(),
            initial_turn[1].clone(),
        ],
    );
    assert_eq!(regenerate_both(&claude, &codex, &home, &data).rows, 1);
    let v1 = store_text(&data);
    let (header, turn) = v1.trim_end().split_once('\n').unwrap();
    assert_eq!(serde_json::from_str::<Value>(header).unwrap()["schema"], 1);
    let existing_turn: Value = serde_json::from_str(turn).unwrap();
    assert_eq!(existing_turn["inputTokens"], 31);

    let rate_only = |bucket, window, used| {
        rollout_json(
            Some(first_at),
            "event_msg",
            json!({"type": "token_count", "info": null, "rate_limits": {
                "limit_id": bucket, "primary": {
                    "window_minutes": window, "used_percent": used, "resets_at": 1789473600,
                }, "credits": {"balance": "fixture-only"},
            }}),
        )
    };
    let counted = |at, input, rates| {
        let mut event: Value = serde_json::from_str(&token_count_json(Some(at), input)).unwrap();
        event["payload"]["rate_limits"] = rates;
        event.to_string()
    };
    let primary = rate_only("codex", 10_080, 100);
    assert_eq!(
        write_rollout(
            &sessions,
            session,
            &[
                session_meta_json(session),
                primary.clone(),
                primary,
                rollout_json(
                    Some(legacy_at),
                    "event_msg",
                    json!({"type": "token_count", "info": null, "rate_limits": {
                        "secondary": {
                            "window_minutes": 10080, "used_percent": 96.25, "resets_at": 1789473600,
                        },
                    }}),
                ),
                rollout_json(
                    Some(&over_cap_at),
                    "event_msg",
                    json!({"type": "token_count", "info": null, "rate_limits": {
                        "limit_id": "codex", "primary": {
                            "window_minutes": 10080, "used_percent": 88, "resets_at": 1789473600,
                        },
                    }}),
                ),
                rate_only("other-bucket", 10_080, 88),
                rate_only("codex", 300, 77),
                initial_turn[0].clone(),
                initial_turn[1].clone(),
                turn_context_json("new-format"),
                counted(
                    second_at,
                    900,
                    json!({"limit_id": "codex", "secondary": {
                        "window_minutes": 10080, "used_percent": 41.5, "resets_at": 1790078400,
                    }}),
                ),
                // Construct this line directly so both occurrences survive JSON serialization.
                format!(
                    r#"{{"timestamp":"{sibling_at}","type":"event_msg","payload":{{
                        "type":"token_count","info":null,"rate_limits":{{"limit_id":"codex",
                        "primary":{{"window_minutes":10080,"used_percent":55,"used_percent":56,"resets_at":1790078400}},
                        "secondary":{{"window_minutes":10080,"used_percent":41.5,"resets_at":1790078400}}}}
                    }}}}"#
                )
                .replace('\n', ""),
                rollout_json(
                    Some("2026-09-11T10:00:06.000Z"),
                    "token_usage_record",
                    json!({"turn_id": "new-format", "response_id": "weekly-response", "usage": {
                        "input_tokens": 62, "cached_input_tokens": 0,
                        "output_tokens": 0, "reasoning_output_tokens": 0,
                    }}),
                ),
                turn_context_json("with-malformed-allowance"),
                counted(
                    "2026-09-11T10:00:07.000Z",
                    73,
                    json!({"limit_id": "codex", "primary": {
                        "window_minutes": 10080, "used_percent": 55, "resets_at": "invalid",
                    }}),
                ),
            ],
        ),
        rollout,
    );

    // A reader-3 cursor already covers the current file, so ordinary change detection cannot backfill it.
    let store = Connection::open(data.join(STORE_FILE)).unwrap();
    let metadata = fs::metadata(&rollout).unwrap();
    let reader_3 = store
        .execute(
            "UPDATE transcripts SET reader = 3, size = ?1, mtime_ms = ?2 WHERE path = ?3",
            rusqlite::params![
                i64::try_from(metadata.len()).unwrap(),
                i64::try_from(epoch_ms(metadata.modified().ok())).unwrap(),
                path_text(&rollout)
            ],
        )
        .unwrap();
    assert_eq!(reader_3, 1);

    let status = regenerate_both(&claude, &codex, &home, &data);
    let stored = store_text(&data);
    let records: Vec<Value> = stored
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let readings: Vec<_> = records
        .iter()
        .filter(|record| record["kind"] == "weeklyAllowance")
        .cloned()
        .collect();
    assert_eq!(
        (
            readings
                .iter()
                .any(|reading| reading["timestamp"] == legacy_at),
            readings
                .iter()
                .any(|reading| reading["timestamp"] == over_cap_at.as_str()),
            status.allowance_skipped,
        ),
        (true, false, 3),
        "legacy timestamp present, over-cap timestamp present, skipped allowance readings"
    );
    assert_eq!(
        readings.len(),
        4,
        "weekly allowance readings in usage.jsonl"
    );
    assert_eq!(records[0]["schema"], 2);
    for (reading, (timestamp, used_percent, resets_at)) in readings.iter().zip([
        (first_at, 100.0, 1_789_473_600),
        (legacy_at, 96.25, 1_789_473_600),
        (second_at, 41.5, 1_790_078_400),
        (sibling_at, 41.5, 1_790_078_400),
    ]) {
        assert_eq!(reading.as_object().unwrap().len(), 5);
        assert_eq!(reading["kind"], "weeklyAllowance");
        assert_eq!(reading["runtime"], "codex");
        assert_eq!(reading["timestamp"], timestamp);
        assert_eq!(reading["usedPercent"].as_f64(), Some(used_percent));
        assert_eq!(reading["resetsAtSeconds"], resets_at);
    }
    let turns: Vec<_> = records
        .iter()
        .filter(|record| record["kind"] == "turn")
        .collect();
    assert_eq!(turns.len(), 3);
    assert_eq!(turns[0], &existing_turn);
    assert_eq!(turns[1]["turnId"], "weekly-response");
    assert_eq!(turns[1]["inputTokens"], 62);
    assert_eq!(
        turns[2]["turnId"],
        format!("{session}:with-malformed-allowance:0")
    );
    assert_eq!(turns[2]["inputTokens"], 73);
    assert_eq!(status.skipped, 0);
    assert_eq!(serde_json::to_value(status).unwrap()["allowanceSkipped"], 3);
    let upgraded_reader: u32 = store
        .query_row(
            "SELECT reader FROM transcripts WHERE path = ?1",
            [path_text(&rollout)],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(upgraded_reader, 5);
    let input_tokens: Vec<_> = turns
        .iter()
        .map(|turn| turn["inputTokens"].clone())
        .collect();
    assert_eq!(json!(input_tokens), json!([31, 62, 73]));

    let unchanged = regenerate_both(&claude, &codex, &home, &data);
    assert_eq!(store_text(&data), stored);
    assert_eq!(
        serde_json::to_value(unchanged).unwrap()["allowanceSkipped"],
        3
    );
    fs::remove_file(&rollout).unwrap();
    regenerate_both(&claude, &codex, &home, &data);
    assert_eq!(store_text(&data), stored);

    let mut bad_reset = records.clone();
    let reading = bad_reset
        .iter_mut()
        .find(|record| record["kind"] == "weeklyAllowance")
        .unwrap();
    reading["resetsAtSeconds"] = json!("1789473600");
    let mut duplicated = records;
    duplicated.push(readings[0].clone());
    // A malformed reading reaches the store only from a usage file being migrated.
    for (name, malformed) in [
        ("string reset", bad_reset),
        ("duplicate reading", duplicated),
    ] {
        let text = malformed
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        let legacy = tmp.0.join(format!("legacy {name}"));
        let store_path = legacy.join(USAGE_FILE);
        write(&store_path, &text);
        let result = regenerate(
            &claude,
            &codex,
            &home,
            &legacy,
            None,
            &TelemetryListener::default(),
            write_atomically,
            save,
        );
        assert_eq!(
            serde_json::to_value(result.unwrap_err()).unwrap(),
            json!({"kind": "usage-file-corrupt"}),
            "{name}",
        );
        assert_eq!(fs::read(&store_path).unwrap(), text.as_bytes(), "{name}");
    }
}

#[test]
fn store_missing_every_folder_names_each_path() {
    let tmp = TempDir::new("missing");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let gone = home.join(".claude");
    let codex = no_codex(&home);
    let error = json!({
        "kind": "usage-folders-missing",
        "claude": path_text(&gone),
        "codex": path_text(&codex),
        "antigravity": path_text(&home.join(".gemini/antigravity-cli"))
    });
    let result = regenerate(
        &gone,
        &codex,
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    assert_eq!(serde_json::to_value(result.unwrap_err()).unwrap(), error);
    // A root with no projects folder, or no rollout folder, holds nothing to read either.
    fs::create_dir_all(&gone).unwrap();
    fs::create_dir_all(&codex).unwrap();
    assert_eq!(
        serde_json::to_value(
            regenerate(
                &gone,
                &codex,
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
        error
    );
    assert!(!data.exists(), "nothing is written for missing folders");
}

#[test]
fn store_launch_reads_nothing_until_first_regenerate() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    // Before the first read, launch does not look at the Claude Code folder at all: a
    // folder that is not there is not reported missing, and no store or index appears.
    let gone = home.join("no-such-claude");
    let codex = no_codex(&home);
    assert_eq!(
        serde_json::to_value(
            regenerate_on_request(
                &RwLock::new(()),
                &gone,
                &codex,
                &home,
                &data,
                None,
                RegenerateTrigger::Launch,
                &TelemetryListener::default(),
                write_atomically,
                save
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "not-started" })
    );
    assert_eq!(
        serde_json::to_value(
            regenerate_on_request(
                &RwLock::new(()),
                &root,
                &codex,
                &home,
                &data,
                None,
                RegenerateTrigger::Launch,
                &TelemetryListener::default(),
                write_atomically,
                save
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "not-started" })
    );
    assert!(
        !data.exists(),
        "launch writes nothing before the first read"
    );
    // Regenerate itself starts the store; after that, launch regenerates as usual.
    let first = regenerate_on_request(
        &RwLock::new(()),
        &root,
        &codex,
        &home,
        &data,
        None,
        RegenerateTrigger::Press,
        &TelemetryListener::default(),
        write_atomically,
        save,
    )
    .expect("Regenerate starts the store");
    let launch = regenerate_on_request(
        &RwLock::new(()),
        &root,
        &codex,
        &home,
        &data,
        None,
        RegenerateTrigger::Launch,
        &TelemetryListener::default(),
        write_atomically,
        save,
    )
    .expect("launch regenerates a started store");
    assert_eq!(counts(&launch), counts(&first));
    assert!(data.join(STORE_FILE).is_file());
}

// The store from both fixture folders: every Codex row is later than every Claude Code row,
// so it is the Claude Code expected file followed by the Codex one's rows.
fn expected_both(home: &Path) -> String {
    let codex = expected_fixture("expected-codex.jsonl", home);
    expected_file(home) + codex.split_once('\n').unwrap().1
}

#[test]
fn store_rebuild_equals_incremental_history() {
    let (tmp, home) = fixture_home();
    let full_root = home.join(".claude");
    let full_codex = home.join(".codex");
    let rebuilt = tmp.0.join("rebuilt");
    regenerate_both(&full_root, &full_codex, &home, &rebuilt);
    assert_eq!(store_text(&rebuilt), expected_both(&home));

    // The same transcripts arriving over four runs: another project first, then half of the
    // main session (its repeated request cut short), then all of it, then its subagents. The
    // rollouts arrive beside them: the fork before the thread it forked from, then that
    // thread, then the other threads, then the archived one.
    let steps_root = home.join(".claude-steps");
    let steps_codex = home.join(".codex-steps");
    let history = tmp.0.join("history");
    copy_tree(
        &full_root.join(TOKEN_SESSION),
        &steps_root.join(TOKEN_SESSION),
    );
    copy_tree(&full_codex.join(CODEX_FORK), &steps_codex.join(CODEX_FORK));
    regenerate_both(&steps_root, &steps_codex, &home, &history);
    let main = fs::read_to_string(full_root.join(MAIN_SESSION)).unwrap();
    let lines: Vec<&str> = main.lines().collect();
    write(
        &steps_root.join(MAIN_SESSION),
        &(lines[..lines.len() / 2].join("\n") + "\n"),
    );
    copy_tree(
        &full_codex.join(CODEX_PARENT),
        &steps_codex.join(CODEX_PARENT),
    );
    regenerate_both(&steps_root, &steps_codex, &home, &history);
    write(&steps_root.join(MAIN_SESSION), &main);
    copy_tree(&full_codex.join("sessions"), &steps_codex.join("sessions"));
    regenerate_both(&steps_root, &steps_codex, &home, &history);
    copy_tree(&full_root.join("projects"), &steps_root.join("projects"));
    copy_tree(&full_codex, &steps_codex);
    let status = regenerate_both(&steps_root, &steps_codex, &home, &history);
    assert_eq!(store_text(&history), store_text(&rebuilt));
    // Claude Code's 11 rows, 2 skipped, 1 unkeyed and 1 unattributed, plus Codex's 10 rows,
    // 2 skipped, 2 unkeyed and 1 unattributed.
    assert_eq!(counts(&status), (21, 4, 3, 2));
    assert!(status.claude_found);
    assert!(status.codex_found);
    assert_eq!(status.codex_folder, path_text(&steps_codex));

    // A deleted store is rebuilt whole.
    for suffix in ["", "-wal", "-shm"] {
        let file = history.join(format!("{STORE_FILE}{suffix}"));
        if file.exists() {
            fs::remove_file(file).unwrap();
        }
    }
    regenerate_both(&steps_root, &steps_codex, &home, &history);
    assert_eq!(store_text(&history), store_text(&rebuilt));
}

#[test]
fn session_start_types_keep_only_direct_evidence() {
    let tmp = TempDir::new("session-start-types");
    let home = tmp.home();
    let claude = home.join(".claude");
    let codex = home.join(".codex");
    let data = tmp.0.join("data");
    let projects = claude.join("projects");
    let rollouts = codex.join("sessions");
    let timestamp = "2026-09-11T10:00:02.000Z";
    let claude_line = |turn: &str, session: &str, marker: Option<&str>, sidechain, output| {
        let mut line: Value = serde_json::from_str(&turn_line(
            turn,
            "/scratch",
            "claude-opus-5",
            json!(output),
            timestamp,
        ))
        .unwrap();
        line["sessionId"] = json!(session);
        line["isSidechain"] = json!(sidechain);
        if let Some(marker) = marker {
            line["entrypoint"] = json!(marker);
        }
        line.to_string() + "\n"
    };
    let read_rows = |total| {
        assert_eq!(regenerate_both(&claude, &codex, &home, &data).rows, total);
        let text = store_text(&data);
        assert!(
            !text.contains("SENTINEL-"),
            "raw evidence leaked into the store"
        );
        for suffix in ["", "-wal"] {
            let file = data.join(format!("{STORE_FILE}{suffix}"));
            let bytes = fs::read(&file).unwrap_or_default();
            assert!(
                !bytes.windows(9).any(|window| window == b"SENTINEL-"),
                "raw evidence leaked into {}",
                file.display()
            );
        }
        let mut rows = BTreeMap::new();
        for line in text.lines().skip(1) {
            let row: Value = serde_json::from_str(line).unwrap();
            let id = row["turnId"].as_str().unwrap().to_owned();
            assert!(rows.insert(id, row).is_none(), "duplicate stored Turn");
        }
        assert_eq!(rows.len(), total);
        rows
    };
    // Check identities and counts through every refresh even on the pre-category baseline.
    let mut mismatches = Vec::new();
    let mut observe = |row: &Value, input, output, category: &str| {
        assert_eq!(row["inputTokens"], json!(input), "{}", row["turnId"]);
        assert_eq!(row["outputTokens"], json!(output), "{}", row["turnId"]);
        let actual = &row["startType"];
        let is_omitted_unattributed = category == "unattributed" && actual.is_null();
        if actual.as_str() != Some(category) && !is_omitted_unattributed {
            mismatches.push((row["turnId"].clone(), actual.clone(), category.to_owned()));
        }
    };

    let claude_cases = [
        ("req-desktop", Some("claude-desktop"), "desktop-app", 11),
        ("req-terminal", Some("cli"), "terminal", 12),
        ("req-missing", None, "unattributed", 13),
    ];
    for (i, (turn, marker, _, output)) in claude_cases.into_iter().enumerate() {
        let session = format!("aaaaaaaa-aaaa-4aaa-8aaa-{:012}", i + 1);
        write(
            &projects.join(format!("-main/{session}.jsonl")),
            &claude_line(turn, &session, marker, false, output),
        );
    }
    let poisoned = "aaaaaaaa-aaaa-4aaa-8aaa-000000000004";
    write(
        &projects.join(format!("-main/{poisoned}.jsonl")),
        &(claude_line("req-poisoned", poisoned, Some("sdk-cli"), false, 14)
            + &claude_line(
                "req-poisoned",
                poisoned,
                Some("SENTINEL-ENTRYPOINT"),
                false,
                15,
            )),
    );
    let streamed = "aaaaaaaa-aaaa-4aaa-8aaa-000000000005";
    write(
        &projects.join(format!("-main/{streamed}.jsonl")),
        &(claude_line("req-stream", streamed, Some("cli"), false, 16)
            + &claude_line("req-stream", streamed, None, false, 17)),
    );
    let resumed = "aaaaaaaa-aaaa-4aaa-8aaa-000000000006";
    write(
        &projects.join(format!("-main/{resumed}.jsonl")),
        &claude_line("req-before-resume", resumed, Some("sdk-cli"), false, 18),
    );
    let main = projects.join(format!("-main/{SESSION}.jsonl"));
    write(
        &main,
        &claude_line("req-main", SESSION, Some("sdk-cli"), false, 19),
    );
    let children = projects.join(format!("-main/{SESSION}/subagents"));
    write(
        &children.join("agent-a1.jsonl"),
        &(claude_line("req-main", SESSION, Some("cli"), true, 1)
            + &claude_line("req-child", SESSION, Some("cli"), true, 20)),
    );
    let child_only = "aaaaaaaa-aaaa-4aaa-8aaa-000000000007";
    write(
        &children.join("agent-a2.jsonl"),
        &claude_line(
            "req-child-only",
            child_only,
            Some("claude-desktop"),
            false,
            21,
        ),
    );

    let rows = read_rows(9);
    for (turn, _, category, output) in claude_cases {
        observe(&rows[turn], 10, output, category);
    }
    observe(&rows["req-poisoned"], 10, 15, "unattributed");
    observe(&rows["req-stream"], 10, 17, "terminal");
    observe(&rows["req-before-resume"], 10, 18, "launcher");
    observe(&rows["req-main"], 10, 19, "launcher");
    observe(&rows["req-child"], 10, 20, "launcher");
    assert_eq!(rows["req-child"]["sessionId"], json!(SESSION));
    assert_eq!(rows["req-child"]["thread"], json!("subagent"));
    observe(&rows["req-child-only"], 10, 21, "unattributed");
    assert_eq!(rows["req-child-only"]["sessionId"], json!(child_only));

    write(
        &main,
        &claude_line("req-main", SESSION, Some("cli"), false, 19),
    );
    write(
        &projects.join(format!("-resumed/{resumed}.jsonl")),
        &claude_line("req-after-resume", resumed, Some("cli"), false, 22),
    );
    let rows = read_rows(10);
    observe(&rows["req-main"], 10, 19, "terminal");
    observe(&rows["req-child"], 10, 20, "terminal");
    assert_eq!(rows["req-child"]["sessionId"], json!(SESSION));
    assert_eq!(rows["req-child"]["thread"], json!("subagent"));
    observe(&rows["req-child-only"], 10, 21, "unattributed");
    observe(&rows["req-before-resume"], 10, 18, "unattributed");
    observe(&rows["req-after-resume"], 10, 22, "unattributed");

    fs::remove_file(children.join("agent-a1.jsonl")).unwrap();
    write(
        &main,
        &(claude_line("req-main", SESSION, Some("cli"), false, 19)
            + &claude_line("req-main", SESSION, Some("sdk-cli"), false, 19)),
    );
    let rows = read_rows(10);
    observe(&rows["req-main"], 10, 19, "unattributed");
    observe(&rows["req-child-only"], 10, 21, "unattributed");
    let retained_child = &rows["req-child"];
    assert_eq!(
        (
            &retained_child["inputTokens"],
            &retained_child["outputTokens"],
            &retained_child["sessionId"],
            &retained_child["thread"],
            &retained_child["startType"],
        ),
        (
            &json!(10),
            &json!(20),
            &json!(SESSION),
            &json!("subagent"),
            &json!("unattributed"),
        ),
        "retained req-child must reflect the conflict in its surviving main transcript"
    );

    let direct_id = "019a3c00-0000-7000-8000-000000000001";
    let fork_id = "019a3c00-0000-7000-8000-000000000002";
    let meta = |fields| rollout_json(Some(timestamp), "session_meta", fields);
    let record = |turn, response, input| {
        rollout_json(
            Some(timestamp),
            "token_usage_record",
            json!({"turn_id": turn, "response_id": response, "usage": {
                "input_tokens": input, "cached_input_tokens": 0,
                "output_tokens": 0, "reasoning_output_tokens": 0
            }}),
        )
    };
    let write_fork = |mirrored_input| {
        write_rollout(
            &rollouts,
            fork_id,
            &[
                meta(
                    json!({"id": fork_id, "session_id": fork_id, "source": "exec",
                    "forked_from_id": direct_id, "originator": "SENTINEL-FORK-ORIGINATOR"}),
                ),
                turn_context_json("fork-turn"),
                record("fork-turn", "mirrored-response", mirrored_input),
                record("fork-turn", "fork-only-response", 25),
            ],
        )
    };
    let fork = write_fork(20);
    let rows = read_rows(12);
    observe(&rows["mirrored-response"], 20, 0, "unattributed");
    observe(&rows["fork-only-response"], 25, 0, "unattributed");

    let direct = write_rollout(
        &rollouts,
        direct_id,
        &[
            meta(
                json!({"id": direct_id, "session_id": direct_id, "source": "cli",
                "originator": "Codex Desktop"}),
            ),
            turn_context_json("direct-turn"),
            record("direct-turn", "mirrored-response", 10),
        ],
    );
    let rows = read_rows(12);
    observe(&rows["mirrored-response"], 20, 0, "terminal");
    observe(&rows["fork-only-response"], 25, 0, "unattributed");
    assert_eq!(rows["mirrored-response"]["sessionId"], json!(fork_id));

    fs::remove_file(direct).unwrap();
    assert_eq!(write_fork(300), fork);
    let rows = read_rows(12);
    observe(&rows["mirrored-response"], 300, 0, "terminal");
    observe(&rows["fork-only-response"], 25, 0, "unattributed");
    assert_eq!(rows["mirrored-response"]["sessionId"], json!(fork_id));

    let codex_cases = [
        (
            "desktop",
            json!({"source": "vscode", "originator": "Codex Desktop"}),
            "desktop-app",
        ),
        (
            "launcher",
            json!({"source": "exec", "originator": "Codex Desktop", "thread_source": "user"}),
            "launcher",
        ),
        (
            "terminal",
            json!({"source": "cli", "originator": "Codex Desktop"}),
            "terminal",
        ),
        (
            "generic-vscode",
            json!({"source": "vscode", "originator": "SENTINEL-OTHER-CLIENT"}),
            "unattributed",
        ),
        (
            "source-object",
            json!({"source": {"subagent": {"thread_spawn": {"parent_thread_id": "SENTINEL-OBJECT-PARENT"}}}}),
            "unattributed",
        ),
        (
            "internal",
            json!({"source": "exec", "thread_source": "internal"}),
            "unattributed",
        ),
        (
            "subagent",
            json!({"source": "cli", "thread_source": "subagent"}),
            "unattributed",
        ),
        (
            "malformed",
            json!({"source": 7, "originator": ["Codex Desktop"]}),
            "unattributed",
        ),
        (
            "missing",
            json!({"originator": "Codex Desktop"}),
            "unattributed",
        ),
        (
            "unknown",
            json!({"source": "SENTINEL-SOURCE", "originator": "Codex Desktop"}),
            "unattributed",
        ),
        (
            "parent",
            json!({"source": "cli", "parent_thread_id": "SENTINEL-PARENT"}),
            "unattributed",
        ),
        (
            "differing-ids",
            json!({"source": "cli", "id": direct_id}),
            "unattributed",
        ),
    ];
    let mut codex_expected = Vec::new();
    for (i, (turn, mut fields, category)) in codex_cases.into_iter().enumerate() {
        let session = format!("019a3c00-0000-7000-8000-{:012}", i + 10);
        fields["session_id"] = json!(session);
        fields
            .as_object_mut()
            .unwrap()
            .entry("id")
            .or_insert_with(|| json!(session));
        write_rollout(
            &rollouts,
            &session,
            &[
                meta(fields),
                turn_context_json(turn),
                token_count_json(Some(timestamp), 31),
            ],
        );
        codex_expected.push((format!("{session}:{turn}:0"), category));
    }
    for (suffix, first, later, category) in [
        (30, json!({"source": "cli"}), "exec", "terminal"),
        (31, json!("SENTINEL-BAD-HEADER"), "cli", "unattributed"),
    ] {
        let session = format!("019a3c00-0000-7000-8000-{suffix:012}");
        let mut header = first;
        if header.is_object() {
            header["id"] = json!(session);
        }
        write_rollout(
            &rollouts,
            &session,
            &[
                meta(header),
                meta(json!({"id": session, "source": later})),
                turn_context_json("copied-header"),
                token_count_json(Some(timestamp), 31),
            ],
        );
        codex_expected.push((format!("{session}:copied-header:0"), category));
    }
    for (suffix, source) in [(32, "cli"), (33, "exec")] {
        let session = format!("019a3c00-0000-7000-8000-{suffix:012}");
        write_rollout(
            &rollouts,
            &session,
            &[
                meta(json!({"id": session, "source": source})),
                turn_context_json("direct-copy"),
                record("direct-copy", "conflicting-response", 32),
            ],
        );
    }
    let rows = read_rows(27);
    for (turn, category) in codex_expected {
        observe(&rows[&turn], 31, 0, category);
    }
    observe(&rows["conflicting-response"], 32, 0, "unattributed");

    assert!(
        mismatches.is_empty(),
        "stored Turn start types (id, actual, expected): {mismatches:#?}"
    );
}

#[test]
fn claude_duplicate_entrypoint_preserves_unattributed_turn_counts() {
    assert_claude_unattributed_turn(
        "bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
        "req-duplicate-entrypoint",
        r#""entrypoint":"sdk-cli","entrypoint":"cli""#,
        41,
    );
}

#[test]
fn claude_out_of_range_entrypoint_preserves_unattributed_turn_counts() {
    assert_claude_unattributed_turn(
        "bbbbbbbb-bbbb-4bbb-8bbb-000000000002",
        "req-out-of-range-entrypoint",
        r#""entrypoint":1e400"#,
        42,
    );
}

fn assert_claude_unattributed_turn(session: &str, turn: &str, fields: &str, output: u64) {
    let tmp = TempDir::new("claude-entrypoint");
    let home = tmp.home();
    let claude = home.join(".claude");
    let data = tmp.0.join("data");
    write_claude_start_type_fixture(
        &claude.join(format!("projects/-main/{session}.jsonl")),
        session,
        turn,
        Some(fields),
        output,
    );

    let valid_turn = format!("{turn}-valid-route");
    write_claude_start_type_fixture(
        &claude.join("projects/-main/bbbbbbbb-bbbb-4bbb-8bbb-000000000003.jsonl"),
        session,
        &valid_turn,
        Some(r#""entrypoint":"cli""#),
        output + 1,
    );

    regenerate_both(&claude, &no_codex(&home), &home, &data);
    let rows = stored_turns(&data);
    assert_eq!(
        rows.len(),
        2,
        "both Turns must survive start metadata parsing"
    );
    for (turn_id, expected_output) in [(turn, output), (&valid_turn, output + 1)] {
        let row = rows
            .iter()
            .find(|row| row["turnId"] == json!(turn_id))
            .unwrap_or_else(|| panic!("missing stored Turn {turn_id}"));
        assert_eq!(row["inputTokens"], json!(10), "{turn_id}");
        assert_eq!(row["outputTokens"], json!(expected_output), "{turn_id}");
    }
    assert_unattributed_start_types(&rows);
}

#[test]
fn claude_blank_session_ids_do_not_attribute_turns() {
    let tmp = TempDir::new("claude-blank-session-ids");
    let home = tmp.home();
    let claude = home.join(".claude");
    let data = tmp.0.join("data");
    let cases = [
        (
            "bbbbbbbb-bbbb-4bbb-8bbb-000000000003",
            "req-blank-with-marker",
            Some(r#""entrypoint":"sdk-cli""#),
            51,
        ),
        (
            "bbbbbbbb-bbbb-4bbb-8bbb-000000000004",
            "req-blank-without-marker",
            None,
            52,
        ),
    ];
    for (file_id, turn, fields, output) in cases {
        write_claude_start_type_fixture(
            &claude.join(format!("projects/-main/{file_id}.jsonl")),
            "",
            turn,
            fields,
            output,
        );
    }

    regenerate_both(&claude, &no_codex(&home), &home, &data);
    let rows = stored_turns(&data);
    assert_eq!(rows.len(), 2);
    for (_, turn, _, output) in cases {
        let row = rows
            .iter()
            .find(|row| row["turnId"] == turn)
            .unwrap_or_else(|| panic!("missing stored Turn {turn}"));
        assert_eq!(row["sessionId"], json!(""), "{turn}");
        assert_eq!(row["inputTokens"], json!(10), "{turn}");
        assert_eq!(row["outputTokens"], json!(output), "{turn}");
    }
    assert_unattributed_start_types(&rows);
}

#[test]
fn codex_truncated_first_header_does_not_attribute_copied_header() {
    let tmp = TempDir::new("codex-truncated-first-header");
    let home = tmp.home();
    let codex = home.join(".codex");
    let data = tmp.0.join("data");
    let session = "019a3c00-bbbb-7bbb-8bbb-000000000005";
    let turn = "truncated-first-header-turn";
    write_rollout(
        &codex.join("sessions"),
        session,
        &[
            r#"{"type":"session_meta","payload":"#.to_owned(),
            rollout_json(
                Some("2026-09-12T13:00:00.000Z"),
                "session_meta",
                json!({"id": session, "session_id": session, "source": "cli"}),
            ),
            turn_context_json(turn),
            token_count_json(Some("2026-09-12T13:00:02.000Z"), 61),
        ],
    );

    regenerate_both(&home.join(".claude"), &codex, &home, &data);
    let rows = stored_turns(&data);
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row["turnId"], json!(format!("{session}:{turn}:0")));
    assert_eq!(row["inputTokens"], json!(61));
    assert_eq!(row["outputTokens"], json!(0));
    assert_unattributed_start_types(&rows);
}

#[test]
fn codex_malformed_non_header_preserves_first_start_type() {
    let tmp = TempDir::new("codex-malformed-non-header");
    let home = tmp.home();
    let codex = home.join(".codex");
    let data = tmp.0.join("data");
    let session = "019a3c00-bbbb-7bbb-8bbb-000000000006";
    let turn = "malformed-non-header-turn";
    write_rollout(
        &codex.join("sessions"),
        session,
        &[
            json!({"timestamp": 42, "type": "event_msg", "payload": {}}).to_string(),
            rollout_json(
                Some("2026-09-12T13:00:00.000Z"),
                "session_meta",
                json!({"id": session, "session_id": session, "source": "cli"}),
            ),
            turn_context_json(turn),
            token_count_json(Some("2026-09-12T13:00:02.000Z"), 62),
        ],
    );

    regenerate_both(&home.join(".claude"), &codex, &home, &data);
    let rows = stored_turns(&data);
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row["turnId"], json!(format!("{session}:{turn}:0")));
    assert_eq!(row["inputTokens"], json!(62));
    assert_eq!(row["outputTokens"], json!(0));
    assert_eq!(row["startType"], json!("terminal"));
}

fn write_claude_start_type_fixture(
    path: &Path,
    session: &str,
    turn: &str,
    entrypoint_fields: Option<&str>,
    output: u64,
) {
    let mut line: Value = serde_json::from_str(&turn_line(
        turn,
        "/scratch",
        "claude-opus-5",
        json!(output),
        "2026-09-12T11:00:00.000Z",
    ))
    .unwrap();
    line["sessionId"] = json!(session);
    let line = line.to_string();
    let line = match entrypoint_fields {
        Some(fields) => {
            let prefix = line.strip_suffix('}').unwrap();
            format!("{prefix},{fields}}}")
        }
        None => line,
    };
    write(path, &(line + "\n"));
}

// The store's transcript cursors as text: each path and what its read yielded.
fn cursor_text(data: &Path) -> String {
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .query_row(
            "SELECT group_concat(path || ' ' || read, char(10)) FROM transcripts",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

fn cursor_readers(data: &Path) -> Vec<u32> {
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .prepare("SELECT DISTINCT reader FROM transcripts")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn stored_turns(data: &Path) -> Vec<Value> {
    store_text(data)
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn assert_unattributed_start_types(rows: &[Value]) {
    let attributed: Vec<_> = rows
        .iter()
        .filter(|row| {
            row.get("startType")
                .is_some_and(|value| value != "unattributed")
        })
        .map(|row| (&row["turnId"], &row["startType"]))
        .collect();
    assert!(
        attributed.is_empty(),
        "stored Turns must be Unattributed: {attributed:?}"
    );
}

#[test]
fn store_missing_codex_folder_reads_claude_alone() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let gone = home.join("no-such-codex");
    let status = regenerate_both(&home.join(".claude"), &gone, &home, &data);
    assert_eq!(store_text(&data), expected_file(&home));
    assert_eq!(counts(&status), (11, 2, 1, 1));
    assert!(status.claude_found);
    assert!(!status.codex_found);
    assert_eq!(status.codex_folder, path_text(&gone));
}

#[test]
fn store_missing_claude_folder_reads_codex_alone() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let gone = home.join("no-such-claude");
    let status = regenerate_both(&gone, &home.join(".codex"), &home, &data);
    assert_eq!(
        store_text(&data),
        expected_fixture("expected-codex.jsonl", &home)
    );
    assert_eq!(counts(&status), (10, 2, 2, 1));
    assert!(!status.claude_found);
    assert!(status.codex_found);
    assert_eq!(status.folder, path_text(&gone));
}

#[test]
fn store_reread_transcript_replaces_its_own_earlier_row() {
    let tmp = TempDir::new("reread");
    let home = tmp.home();
    // A branch switch mid-turn: two lines of one request, equal in all but the branch. The
    // later branch sorts first, so no ranking of the two rows can stand in for line order.
    let line = |branch: &str| {
        let mut line: Value = serde_json::from_str(&turn_line(
            "req_1",
            "/nowhere/x",
            "claude-opus-5",
            json!(40),
            "2026-05-01T09:00:00.000Z",
        ))
        .unwrap();
        line["gitBranch"] = json!(branch);
        line.to_string() + "\n"
    };
    let root = home.join(".claude");
    let transcript = root.join(format!("projects/-p/{SESSION}.jsonl"));
    let data = tmp.0.join("data");
    write(&transcript, &line("main"));
    regenerate_into(&root, &home, &data, None);
    write(&transcript, &(line("main") + &line("feature-b")));
    regenerate_into(&root, &home, &data, None);

    let rebuilt = tmp.0.join("rebuilt");
    regenerate_into(&root, &home, &rebuilt, None);
    assert_eq!(store_text(&data), store_text(&rebuilt));
    let row: Value = serde_json::from_str(store_text(&data).lines().nth(1).unwrap()).unwrap();
    assert_eq!(row["branch"], json!("feature-b"));
}

// A turn that happened spent its tokens, so its row stays once a re-read transcript no longer
// holds it, as it does once its transcript is deleted.
#[test]
fn store_keeps_turn_its_transcript_no_longer_holds() {
    let tmp = TempDir::new("retain");
    let home = tmp.home();
    let line = |request_id: &str, output_tokens: u64| {
        turn_line(
            request_id,
            "/nowhere/x",
            "claude-opus-5",
            json!(output_tokens),
            "2026-05-01T09:00:00.000Z",
        ) + "\n"
    };
    let row = |text: &str, turn_id: &str| -> Value {
        text.lines()
            .skip(1)
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|row| row["turnId"] == json!(turn_id))
            .unwrap_or_else(|| panic!("{turn_id} is stored"))
    };
    let root = home.join(".claude");
    let transcript = root.join(format!("projects/-p/{SESSION}.jsonl"));
    let data = tmp.0.join("data");
    write(&transcript, &(line("req-a", 10) + &line("req-b", 20)));
    regenerate_into(&root, &home, &data, None);
    let first = store_text(&data);

    write(&transcript, &line("req-a", 3000));
    let status = regenerate_into(&root, &home, &data, None);
    let second = store_text(&data);
    assert_eq!(status.rows, 2);
    assert_eq!(row(&second, "req-b"), row(&first, "req-b"));
    assert_eq!(row(&first, "req-b")["outputTokens"], json!(20));
    assert_eq!(row(&second, "req-a")["outputTokens"], json!(3000));
}

fn cursor_rows(data: &Path) -> Vec<(String, u32, i64, i64, String)> {
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .prepare("SELECT path, reader, size, mtime_ms, read FROM transcripts ORDER BY path")
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

// The Turns and cursors of a run commit together: a save that fails on a cursor, after every Turn
// upsert ran, keeps what the run before it saved, so the next run re-reads that transcript. A size
// past i64::MAX is one SQLite cannot hold. Mutation: commit the Turns before the cursors.
#[test]
fn regenerate_failure_late_in_save_keeps_rows_and_cursors() {
    let tmp = TempDir::new("late-save-failure");
    let home = tmp.home();
    let line = |request_id: &str, output_tokens: u64| {
        turn_line(
            request_id,
            "/nowhere/x",
            "claude-opus-5",
            json!(output_tokens),
            "2026-05-01T09:00:00.000Z",
        ) + "\n"
    };
    let root = home.join(".claude");
    let transcript = root.join(format!("projects/-p/{SESSION}.jsonl"));
    let data = tmp.0.join("data");
    write(&transcript, &line("req-a", 10));
    regenerate_into(&root, &home, &data, None);
    let rows = store_text(&data);
    let cursors = cursor_rows(&data);
    let stored = |data: &Path| -> Vec<(Value, Value)> {
        stored_turns(data)
            .iter()
            .map(|row| (row["turnId"].clone(), row["outputTokens"].clone()))
            .collect()
    };
    assert_eq!(stored(&data), [(json!("req-a"), json!(10))]);
    assert_eq!(cursors.len(), 1);

    write(&transcript, &(line("req-a", 10) + &line("req-b", 20)));
    let failed = regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            let mut transcripts = update.transcripts.clone();
            for cursor in transcripts.values_mut() {
                cursor.size = u64::MAX;
            }
            save(
                conn,
                &StoreUpdate {
                    transcripts: &transcripts,
                    ..*update
                },
            )
        },
    );
    assert_eq!(
        serde_json::to_value(failed.unwrap_err()).unwrap(),
        json!({ "kind": "io", "error": "Other" })
    );
    assert_eq!(stored(&data), [(json!("req-a"), json!(10))]);
    assert_eq!(store_text(&data), rows);
    assert_eq!(cursor_rows(&data), cursors);
}

// Migration brings the cursors with the rows, so the first refresh skips an unchanged transcript
// whose placeholder copy of a Turn would replace the final count another transcript, since
// deleted, gave it. Mutation: migration drops the cursors.
#[test]
fn first_refresh_after_migration_keeps_a_final_count_an_unchanged_copy_would_replace() {
    let tmp = TempDir::new("first-refresh");
    let home = tmp.home();
    let root = home.join(".claude");
    let placeholder = root
        .join("projects")
        .join("-p")
        .join(format!("{SESSION}.jsonl"));
    let deleted = root
        .join("projects")
        .join("-q")
        .join(format!("{SESSION}.jsonl"));
    write(
        &placeholder,
        &(with_stop_reason(
            turn_line(
                "req_shared",
                "/nowhere/x",
                "claude-opus-5",
                json!(4),
                "2026-05-01T09:00:00.000Z",
            ),
            None,
        ) + "\n"),
    );
    let metadata = fs::metadata(&placeholder).unwrap();
    let data = tmp.0.join("data");
    write(
        &data.join(USAGE_FILE),
        concat!(
            "{\"kind\":\"header\",\"schema\":1,\"displayName\":null}\n",
            "{\"kind\":\"turn\",\"runtime\":\"claude-code\",\"turnId\":\"req_shared\",",
            "\"sessionId\":\"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\",",
            "\"timestamp\":\"2026-05-01T09:00:00.000Z\",\"model\":\"claude-opus-5\",",
            "\"inputTokens\":10,\"outputTokens\":500,\"outputRecorded\":true,",
            "\"outputSource\":\"transcript\",\"cacheReadTokens\":null,\"cacheWrite5mTokens\":null,",
            "\"cacheWrite1hTokens\":null,\"cacheWriteTokens\":null,\"thinkingTokens\":null,",
            "\"thread\":\"main\",\"agentType\":null,\"workingDirectory\":\"/nowhere/x\",",
            "\"branch\":\"main\",\"repository\":null,\"repositoryRule\":\"unattributed\"}\n",
        ),
    );
    let cursor = |size: u64, mtime_ms: u64| {
        json!({
            "size": size, "mtimeMs": mtime_ms, "skipped": 0, "unkeyed": 0,
            "turnIds": ["req_shared"], "claudeSessionIds": [SESSION],
        })
    };
    let mut index = json!({ "reader": 5, "transcripts": {}, "lastRun": 1777626000000_u64 });
    index["transcripts"][path_text(&placeholder)] =
        cursor(metadata.len(), epoch_ms(metadata.modified().ok()));
    index["transcripts"][path_text(&deleted)] = cursor(9000, 1777626000000);
    write(&data.join(INDEX_FILE), &index.to_string());

    let status = regenerate_into(&root, &home, &data, None);
    assert_eq!(status.rows, 1);
    let turn = &stored_turns(&data)[0];
    assert_eq!(
        (
            &turn["turnId"],
            &turn["outputTokens"],
            &turn["outputRecorded"]
        ),
        (&json!("req_shared"), &json!(500), &json!(true))
    );
    let kept: Vec<(String, u32, i64)> = cursor_rows(&data)
        .into_iter()
        .map(|(path, reader, size, ..)| (path, reader, size))
        .collect();
    assert!(
        kept.contains(&(path_text(&placeholder), 5, metadata.len() as i64)),
        "the imported cursor is stored: {kept:?}"
    );
}

// The save is given the stored last run, the one value every run moves, so an unchanged folder's
// save changes no row at all. Mutation: upsert a Turn or cursor whether or not it differs.
#[test]
fn store_unchanged_folder_rewrites_nothing() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let first = regenerate_into(&root, &home, &data, None);
    let text = store_text(&data);
    // With no overlap, the index skips transcripts with unchanged size and modification time,
    // even when their lines have been replaced.
    let main = root.join(MAIN_SESSION);
    let stamp = fs::metadata(&main).unwrap().modified().unwrap();
    let size = fs::metadata(&main).unwrap().len() as usize;
    fs::write(&main, "x".repeat(size - 1) + "\n").unwrap();
    fs::File::options()
        .write(true)
        .open(&main)
        .unwrap()
        .set_modified(stamp)
        .unwrap();

    let mut changes = None;
    let second = regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            let last_run: String = conn
                .query_row("SELECT value FROM meta WHERE key = 'last_run'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let before = conn.total_changes();
            save(
                conn,
                &StoreUpdate {
                    last_run: last_run.parse().unwrap(),
                    ..*update
                },
            )?;
            changes = Some(conn.total_changes() - before);
            Ok(())
        },
    )
    .expect("regenerate succeeds");
    assert_eq!(changes, Some(0));
    assert_eq!(store_text(&data), text);
    assert_eq!(counts(&second), counts(&first));
    assert_eq!(counts(&second), (11, 2, 1, 1));
}

// A spool as the receiver leaves it, in arrival order: an earlier then a later count for
// `req_S3_recovered`, a count for the recorded `req_S1_subagent`, a corrupt line, an id past
// 64 bytes, and an id no transcript holds, like the request that names a session.
const SPOOL_FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-telemetry/spool.jsonl"
);
const UNKNOWN_SPOOL_LINE: &str =
    "{\"requestId\":\"req_01SyntheticSessionTitle1\",\"outputTokens\":14}\n";

fn regenerate_joining(
    root: &Path,
    home: &Path,
    data_dir: &Path,
    telemetry: &TelemetryListener,
) -> UsageStatus {
    regenerate(
        root,
        &no_codex(home),
        home,
        data_dir,
        None,
        telemetry,
        write_atomically,
        save,
    )
    .expect("regenerate succeeds")
}

fn spool_text(data_dir: &Path) -> String {
    fs::read_to_string(data_dir.join(SPOOL_FILE)).unwrap()
}

// The (recovered, unmatched) counts the status command reports.
fn join_counts(telemetry: &TelemetryListener) -> (Value, Value) {
    let status = serde_json::to_value(telemetry.status()).unwrap();
    (status["recovered"].clone(), status["unmatched"].clone())
}

// The fixture's store with `req_S3_recovered` taking the spool's later count, 480.
fn expected_recovered(home: &Path) -> String {
    expected_file(home)
        .lines()
        .map(|line| {
            let line = if line.contains("\"req_S3_recovered\"") {
                line.replace(
                    "\"outputTokens\":8,\"outputRecorded\":false,\"outputSource\":\"transcript\"",
                    "\"outputTokens\":480,\"outputRecorded\":true,\"outputSource\":\"telemetry\"",
                )
            } else {
                line.to_string()
            };
            line + "\n"
        })
        .collect()
}

// Mutations: override a turn whatever its `output_recorded` (S1 takes 999); let the earlier of
// two lines for one id win (S3 takes 12); count `recovered` over the rows changed this run
// only (the second run reports 0).
#[test]
fn store_joins_spool_counts() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    regenerate_joining(&root, &home, &data, &telemetry);
    // S3 alone changes, and only its output: S2 has no spool line and stays unrecorded, S1's
    // transcript recorded its count, and the input and cache counts stay the transcript's.
    assert_eq!(store_text(&data), expected_recovered(&home));
    assert_eq!(join_counts(&telemetry), (json!(1), json!(1)));
    // The applied, corrupt and over-long lines are gone; the unknown id is kept.
    assert_eq!(spool_text(&data), UNKNOWN_SPOOL_LINE);

    // `recovered` covers the whole store, so a run that changes nothing reports it still.
    regenerate_joining(&root, &home, &data, &telemetry);
    assert_eq!(store_text(&data), expected_recovered(&home));
    assert_eq!(join_counts(&telemetry), (json!(1), json!(1)));
    assert_eq!(spool_text(&data), UNKNOWN_SPOOL_LINE);
}

// Mutation: drop the seed from the previous store's telemetry rows (S3 falls back to 8).
#[test]
fn store_reseeds_recovered_counts_from_the_previous_store() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    regenerate_joining(&root, &home, &data, &TelemetryListener::default());
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    regenerate_joining(&root, &home, &data, &TelemetryListener::default());
    // The spool no longer holds S3's count, and with only an earlier reader's cursors every
    // transcript is read again, so S3's re-read row carries the placeholder once more.
    fs::write(data.join(SPOOL_FILE), "").unwrap();
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .execute("UPDATE transcripts SET reader = 1", [])
        .unwrap();
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    assert_eq!(store_text(&data), expected_recovered(&home));
    assert_eq!(join_counts(&telemetry), (json!(1), json!(0)));
}

// Mutations: keep the oldest 5,000 unmatched records rather than the newest; drop the cap.
#[test]
fn spool_compaction_caps_unmatched_records() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let unmatched: Vec<String> = (0..5_003)
        .map(|n| format!("{{\"requestId\":\"req_unmatched_{n:05}\",\"outputTokens\":{n}}}\n"))
        .collect();
    let matched = "{\"requestId\":\"req_S3_recovered\",\"outputTokens\":480}\n";
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    write(
        &data.join(SPOOL_FILE),
        &(unmatched[..2_000].concat() + matched + &unmatched[2_000..].concat()),
    );
    regenerate_joining(&root, &home, &data, &telemetry);
    assert_eq!(spool_text(&data), unmatched[3..].concat());
    assert_eq!(join_counts(&telemetry), (json!(1), json!(5_000)));
}

// Each write and save seam call records whether the spool lock was held at that moment: the
// store's save runs without it, so a post during a refresh never waits on it, and only the
// spool's compaction holds it. Mutation: hold the spool lock across the save.
#[test]
fn regenerate_writes_the_store_outside_the_spool_lock() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    let writes = std::cell::RefCell::new(Vec::new());
    let held = || matches!(telemetry.spool.try_lock(), Err(TryLockError::WouldBlock));
    regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &telemetry,
        |path, text| {
            writes
                .borrow_mut()
                .push((file_name(path).to_string(), held()));
            write_atomically(path, text)
        },
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            writes.borrow_mut().push((STORE_FILE.to_string(), held()));
            save(conn, update)
        },
    )
    .expect("regenerate succeeds");
    assert_eq!(
        writes.into_inner(),
        [
            (STORE_FILE.to_string(), false),
            (SPOOL_FILE.to_string(), true),
        ]
    );
}

// A record posted while the store is written, a Turn the store holds but this write has not
// recorded, survives compaction after the corrupt line posted with it is dropped.
// Mutations: compact only the kept records; copy the tail's bytes raw; filter the tail through
// the matched Turns.
#[test]
fn regenerate_keeps_records_posted_during_the_store_write() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &telemetry,
        write_atomically,
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            {
                let _spool = telemetry
                    .spool
                    .try_lock()
                    .expect("spool lock free during the store write");
                let mut spool = fs::OpenOptions::new()
                    .append(true)
                    .open(data.join(SPOOL_FILE))
                    .unwrap();
                io::Write::write_all(&mut spool, b"garbage-without-newline").unwrap();
                io::Write::write_all(
                    &mut spool,
                    b"\n{\"requestId\":\"req_S2_unrecorded\",\"outputTokens\":7}\n",
                )
                .unwrap();
            }
            save(conn, update)
        },
    )
    .expect("regenerate succeeds");
    assert_eq!(
        spool_text(&data),
        format!("{UNKNOWN_SPOOL_LINE}{{\"requestId\":\"req_S2_unrecorded\",\"outputTokens\":7}}\n")
    );
}

// Deleting the spool is the person's to keep (docs/PRIVACY.md), so a spool deleted while the
// store is written is not recreated. Mutation: compact when the spool is missing.
#[test]
fn regenerate_leaves_a_spool_deleted_during_the_run_deleted() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &telemetry,
        write_atomically,
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            fs::remove_file(data.join(SPOOL_FILE)).unwrap();
            save(conn, update)
        },
    )
    .expect("regenerate succeeds");
    assert!(!data.join(SPOOL_FILE).exists());
    assert_eq!(join_counts(&telemetry), (json!(1), json!(0)));
}

// A spool deleted and recreated while the store is written is another file, so compaction
// leaves it as it is. Mutation: skip the prefix check and read from the old offset.
#[test]
fn regenerate_leaves_a_spool_replaced_during_the_run_as_replaced() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    let fixture_len = fs::metadata(SPOOL_FIXTURE).unwrap().len() as usize;
    let mut replacement = String::new();
    let mut n = 0;
    while replacement.len() < fixture_len {
        replacement.push_str(&format!(
            "{{\"requestId\":\"req_replacement_{n:05}\",\"outputTokens\":1}}\n"
        ));
        n += 1;
    }
    regenerate(
        &root,
        &no_codex(&home),
        &home,
        &data,
        None,
        &telemetry,
        write_atomically,
        |conn: &mut Connection, update: &StoreUpdate<'_>| {
            fs::remove_file(data.join(SPOOL_FILE)).unwrap();
            fs::write(data.join(SPOOL_FILE), &replacement).unwrap();
            save(conn, update)
        },
    )
    .expect("regenerate succeeds");
    assert_eq!(spool_text(&data), replacement);
    assert_eq!(join_counts(&telemetry), (json!(1), json!(0)));
}

// The spool the receiver left, which nothing in this app deletes.
const KEPT_SPOOL: &str = "{\"requestId\":\"req_kept\",\"outputTokens\":5}\n";

// The failure's wire object, or "ok" for a success where a refusal is expected.
fn failure<T>(result: Result<T, UsageFailure>) -> Value {
    result.map_or_else(
        |error| serde_json::to_value(error).unwrap(),
        |_| json!("ok"),
    )
}

fn listener_state(telemetry: &TelemetryListener) -> (Value, Value) {
    let status = serde_json::to_value(telemetry.status()).unwrap();
    (status["listening"].clone(), status["reason"].clone())
}

// A store holding `req-a` alone, read from one transcript under `home`.
fn store_of_one_turn(home: &Path, data: &Path) -> PathBuf {
    let transcript = home.join(format!(".claude/projects/-p/{SESSION}.jsonl"));
    write(
        &transcript,
        &(turn_line(
            "req-a",
            "/nowhere/x",
            "claude-opus-5",
            json!(10),
            "2026-05-01T09:00:00.000Z",
        ) + "\n"),
    );
    regenerate_into(&home.join(".claude"), home, data, None);
    transcript
}

fn stored_turn_ids(data: &Path) -> Vec<Value> {
    stored_turns(data)
        .iter()
        .map(|row| row["turnId"].clone())
        .collect()
}

// Paused is refused before the folders are looked at. Mutation: check Recording after the folder
// check (every folder missing answers usage-folders-missing).
#[test]
fn paused_regenerate_reads_nothing() {
    let tmp = TempDir::new("paused-regenerate");
    let home = tmp.home();
    let data = tmp.0.join("data");
    store_of_one_turn(&home, &data);
    pause_recording(&data);
    let rows = store_text(&data);
    let gone = home.join("no-such-claude");
    let result = regenerate(
        &gone,
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    assert_eq!(failure(result), json!({ "kind": "recording-paused" }));
    assert_eq!(store_text(&data), rows);
}

// The launch refresh of a paused store reads no transcript, so a Turn written since stays out of
// the store and the cursors stay as they were. Mutation: the predicate ignores Paused.
#[test]
fn paused_launch_refresh_is_idle() {
    let tmp = TempDir::new("paused-launch-refresh");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let transcript = store_of_one_turn(&home, &data);
    pause_recording(&data);
    let cursors = cursor_rows(&data);
    let line = |request_id: &str, output_tokens: u64| {
        turn_line(
            request_id,
            "/nowhere/x",
            "claude-opus-5",
            json!(output_tokens),
            "2026-05-01T09:00:00.000Z",
        ) + "\n"
    };
    write(&transcript, &(line("req-a", 10) + &line("req-b", 20)));
    let result = regenerate_on_request(
        &RwLock::new(()),
        &home.join(".claude"),
        &no_codex(&home),
        &home,
        &data,
        None,
        RegenerateTrigger::Launch,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    assert_eq!(failure(result), json!({ "kind": "recording-paused" }));
    assert_eq!(stored_turn_ids(&data), [json!("req-a")]);
    assert_eq!(cursor_rows(&data), cursors);
}

// Mutation: the listener's predicate ignores Paused.
#[test]
fn paused_launch_does_not_listen_and_keeps_the_spool() {
    let tmp = TempDir::new("paused-launch-listener");
    let home = tmp.home();
    let data = tmp.0.join("data");
    store_of_one_turn(&home, &data);
    pause_recording(&data);
    fs::write(data.join(SPOOL_FILE), KEPT_SPOOL).unwrap();
    let telemetry = Arc::new(TelemetryListener::default());
    telemetry.launch(&data);
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("recording-paused"))
    );
    assert_eq!(
        fs::read(data.join(SPOOL_FILE)).unwrap(),
        KEPT_SPOOL.as_bytes()
    );
}

// A store file a refused migration left with no schema is not history the person started: launch
// reads nothing, so no store is built before they open Usage or press Regenerate. Mutation: the launch check takes any
// present store file for history.
#[test]
fn launch_refresh_reads_nothing_when_the_store_file_holds_no_schema() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join(USAGE_FILE), "not a usage line\n").unwrap();
    assert!(open_store(&data).is_err(), "the corrupt history is refused");
    fs::rename(data.join(USAGE_FILE), tmp.0.join("moved-usage.jsonl")).unwrap();
    let schema_objects = || -> i64 {
        Connection::open(data.join(STORE_FILE))
            .unwrap()
            .query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(
        schema_objects(),
        0,
        "the leftover store file holds no schema"
    );
    let result = regenerate_on_request(
        &RwLock::new(()),
        &home.join(".claude"),
        &home.join(".codex"),
        &home,
        &data,
        None,
        RegenerateTrigger::Launch,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    assert_eq!(failure(result), json!({ "kind": "not-started" }));
    assert_eq!(schema_objects(), 0, "launch built no store");
}

// A store the person deleted by hand while the app ran is started afresh with Recording On, so the
// listener's earlier pause no longer holds. Mutation: regenerate leaves the listener's pause set.
#[test]
fn regenerate_of_a_fresh_store_clears_a_stale_pause() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    telemetry.pause();
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("recording-paused"))
    );
    regenerate_on_request(
        &RwLock::new(()),
        &home.join(".claude"),
        &home.join(".codex"),
        &home,
        &data,
        None,
        RegenerateTrigger::Press,
        &telemetry,
        write_atomically,
        save,
    )
    .expect("Regenerate starts the store");
    assert_eq!(recording(&data), Ok(RecordingState::On));
    assert_ne!(
        listener_state(&telemetry).1,
        json!("recording-paused"),
        "the listener still claims a pause the store does not hold"
    );
}

// Pending history is not a ready store, before a migration and after one fails, so launch does
// not listen. Mutation: launch listens while a migration is pending.
#[test]
fn pending_or_failed_migration_does_not_listen() {
    let tmp = TempDir::new("pending-migration-listener");
    let home = tmp.home();
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join(USAGE_FILE), "not a usage line\n").unwrap();
    fs::write(data.join(SPOOL_FILE), KEPT_SPOOL).unwrap();

    let pending = Arc::new(TelemetryListener::default());
    pending.launch(&data);
    assert_eq!(
        listener_state(&pending),
        (json!(false), json!("usage-file-off"))
    );

    let result = regenerate(
        &home.join("no-such-claude"),
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    );
    assert_eq!(failure(result), json!({ "kind": "usage-file-corrupt" }));
    let failed = Arc::new(TelemetryListener::default());
    failed.launch(&data);
    assert_eq!(
        listener_state(&failed),
        (json!(false), json!("usage-file-off"))
    );
    assert_eq!(
        fs::read(data.join(SPOOL_FILE)).unwrap(),
        KEPT_SPOOL.as_bytes()
    );
}

// A run that starts the store joins nothing from a spool it finds and leaves it as it is.
// Mutation: read or delete the spool when no store was open.
#[test]
fn regenerate_without_a_store_keeps_the_spool_and_joins_nothing() {
    let (tmp, home) = fixture_home();
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::copy(SPOOL_FIXTURE, data.join(SPOOL_FILE)).unwrap();
    let telemetry = TelemetryListener::default();
    regenerate_joining(&root, &home, &data, &telemetry);
    assert_eq!(
        fs::read(data.join(SPOOL_FILE)).unwrap(),
        fs::read(SPOOL_FIXTURE).unwrap()
    );
    // S3 keeps the transcript's placeholder count, not the spool's 480.
    assert_eq!(store_text(&data), expected_file(&home));
    assert_eq!(join_counts(&telemetry), (json!(0), json!(0)));
}

#[test]
fn codex_work_item_evidence_stays_with_its_turn_and_repository() {
    use crate::test_support::ThreadLogCapture;
    use crate::usage::test_support::{git_origin, slashed};

    // Windows reads a folder without a drive as relative, so there a folder compared with the
    // startup checkout carries one. A file address puts the drive after the slash that ends its host.
    macro_rules! on_drive {
        ($path:literal) => {
            if cfg!(windows) {
                concat!("C:", $path)
            } else {
                $path
            }
        };
        (file $host:literal, $path:literal) => {
            if cfg!(windows) {
                concat!("file://", $host, "/C:", $path)
            } else {
                concat!("file://", $host, $path)
            }
        };
    }

    const TIMESTAMP: &str = "2026-09-11T10:00:00.000Z";
    const MODEL: &str = "gpt-5.4-mini";
    const STARTUP_JOB: &str = on_drive!("/work/jobs/8");
    const ENCODED_JOB: &str = on_drive!(file "", "/work/jobs/%38");
    const OUTSIDE_CHECKOUT: &str = on_drive!("/work/other");
    const POSIX_JOB: &str = "/work/jobs/8";
    const ACME: &str = "https://user:SYNTHETIC-CREDENTIAL@github.com:443/Acme/Repo.git?SYNTHETIC-QUERY#SYNTHETIC-FRAGMENT";
    const OTHER: &str = "git@github.com:other/repo.git";
    const OFF_REPO: &str = "file:///foreign/execution-only";
    const MAIN_ID: &str = "019a3c00-0000-7000-8000-000000000001";
    const BRANCH_ID: &str = "019a3c00-0000-7000-8000-000000000002";
    const REPLAY_ID: &str = "019a3c00-0000-7000-8000-000000000003";

    let tmp = TempDir::new("codex-work-item-evidence");
    let home = tmp.home();
    let claude = home.join(".claude");
    let codex = home.join(".codex");
    let rollouts = codex.join("sessions");
    let data = tmp.0.join("data");
    let diagnostics = ThreadLogCapture::start();
    let header = |id: &str, cwd: &str, branch: &str, remote: Option<&str>| {
        let mut git = json!({"branch": branch});
        if let Some(remote) = remote {
            git["repository_url"] = json!(remote);
        }
        json!({"id": id, "cwd": cwd, "source": "cli", "thread_source": "user", "git": git})
    };
    let meta = |payload| rollout_json(Some(TIMESTAMP), "session_meta", payload);
    let context = |turn: &str, cwd: &str| {
        rollout_json(
            Some(TIMESTAMP),
            "turn_context",
            json!({"turn_id": turn, "model": MODEL, "cwd": cwd}),
        )
    };
    let record_with_output = |turn: &str, response: &str, output| {
        rollout_json(
            Some(TIMESTAMP),
            "token_usage_record",
            json!({
                "turn_id": turn,
                "response_id": response,
                "usage": {
                    "input_tokens": 100,
                    "cached_input_tokens": 30,
                    "output_tokens": output,
                    "reasoning_output_tokens": 2,
                },
            }),
        )
    };
    let record = |turn: &str, response: &str| record_with_output(turn, response, 7);
    let command =
        |turn: &str, thread: &str, event_turn: &str, status: &str, exit_code, cwd: &str| {
            rollout_json(
                Some(TIMESTAMP),
                "event_msg",
                json!({
                    "type": "item_completed",
                    "thread_id": thread,
                    "turn_id": event_turn,
                    "item": {
                        "type": "CommandExecution", "id": format!("command-{turn}"),
                        "status": status, "exit_code": exit_code, "cwd": cwd,
                        "command": ["sh", "-c", "echo SYNTHETIC-COMMAND"],
                        "parsed_cmd": [], "source": "agent",
                        "aggregated_output": "SYNTHETIC-RESULT",
                    },
                }),
            )
        };
    let write_case = |name: &str, payload: Value, turns_and_events: Vec<String>| {
        let mut lines = vec![meta(payload)];
        lines.extend(turns_and_events);
        write_rollout(&rollouts, name, &lines)
    };
    let expected_payload = |response: &str, repository: Option<&str>, rule: &str| {
        json!({
            "kind": "turn", "runtime": "codex", "turnId": response, "sessionId": MAIN_ID,
            "timestamp": TIMESTAMP, "model": MODEL, "inputTokens": 70, "outputTokens": 7,
            "outputRecorded": true, "outputSource": "transcript", "cacheReadTokens": 30,
            "cacheWrite5mTokens": null, "cacheWrite1hTokens": null, "cacheWriteTokens": null,
            "thinkingTokens": 2, "thread": "main", "agentType": null, "workingDirectory": STARTUP_JOB,
            "branch": "main", "repository": repository, "repositoryRule": rule,
            "startType": "terminal",
        })
    };
    let assert_decision = |row: &Value, expected: &str| {
        assert_eq!(
            row.get("codexWorkItem"),
            Some(&json!(expected)),
            "recorded work item for {}",
            row["turnId"]
        );
    };

    let mut main_turns = vec![
        context("main-first", STARTUP_JOB),
        record("main-first", "response-main-first"),
        context("main-later", ENCODED_JOB),
        record("main-later", "response-main-later"),
    ];
    for (turn, thread, event_turn, status, exit_code) in [
        ("off-repo", MAIN_ID, "off-repo", "completed", 0),
        ("wrong-thread", BRANCH_ID, "wrong-thread", "completed", 0),
        ("wrong-turn", MAIN_ID, "another-turn", "completed", 0),
        ("failed-status", MAIN_ID, "failed-status", "failed", 0),
        ("nonzero-exit", MAIN_ID, "nonzero-exit", "completed", 1),
    ] {
        main_turns.extend([
            context(turn, STARTUP_JOB),
            command(turn, thread, event_turn, status, exit_code, OFF_REPO),
            record(turn, &format!("response-{turn}")),
        ]);
    }
    main_turns.extend([
        context("conflicting-contexts", STARTUP_JOB),
        context("conflicting-contexts", "/work/conflicting-context"),
        record("conflicting-contexts", "response-conflicting-contexts"),
    ]);
    let main_rollout = write_case(
        "main",
        header(MAIN_ID, STARTUP_JOB, "main", Some(ACME)),
        main_turns,
    );

    write_case(
        "branch",
        header(BRANCH_ID, "/work/opaque", "job/7", Some(ACME)),
        vec![
            context("branch-first", "/work/opaque"),
            record("branch-first", "response-branch-first"),
            context("branch-later", "/work/opaque"),
            record("branch-later", "response-branch-later"),
        ],
    );
    for (index, (name, startup, cwd, branch, remote)) in [
        (
            "jira",
            "/work/opaque",
            "/work/opaque",
            "feature/PROJ-7",
            Some(ACME),
        ),
        ("missing-remote", STARTUP_JOB, STARTUP_JOB, "main", None),
        (
            "sibling",
            "/work/checkout",
            "/work/jobs/42",
            "main",
            Some(ACME),
        ),
        (
            "opaque",
            "/work/checkout",
            "/work/opaque",
            "main",
            Some(ACME),
        ),
        (
            "nested",
            "/work/checkout",
            "/work/checkout/.claude/worktrees/job-42",
            "main",
            Some(ACME),
        ),
        (
            "conflicting-number",
            STARTUP_JOB,
            STARTUP_JOB,
            "job/7",
            Some(ACME),
        ),
        (
            "zero-led",
            "/work/checkout",
            "/work/checkout",
            "job/042",
            Some(ACME),
        ),
        (
            "traversal",
            STARTUP_JOB,
            on_drive!("/work/checkout/../jobs/8"),
            "main",
            Some(ACME),
        ),
        (
            "nonlocal-uri",
            STARTUP_JOB,
            on_drive!(file "foreign", "/work/jobs/8"),
            "main",
            Some(ACME),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("019a3c00-0000-7000-8000-{:012}", index + 10);
        write_case(
            name,
            header(&id, startup, branch, remote),
            vec![
                context(name, cwd),
                record(name, &format!("response-{name}")),
            ],
        );
    }

    let checkout = home.join("jobs/42");
    git_origin(&checkout, "https://github.com/acme/repo.git");
    let checkout = slashed(&path_text(&checkout));
    write_case(
        "live-origin",
        header(
            "019a3c00-0000-7000-8000-000000000004",
            &checkout,
            "main",
            Some(OTHER),
        ),
        vec![
            context("live-origin", &checkout),
            record("live-origin", "response-live-origin"),
        ],
    );

    let mut replay = header(REPLAY_ID, STARTUP_JOB, "main", Some(OTHER));
    replay["session_id"] = json!(MAIN_ID);
    replay["forked_from_id"] = json!(MAIN_ID);
    write_case(
        "fork-only",
        replay.clone(),
        vec![
            context("fork-only", STARTUP_JOB),
            record("fork-only", "response-fork-only"),
        ],
    );

    regenerate_both(&claude, &codex, &home, &data);
    let mut rows: BTreeMap<_, _> = stored_turns(&data)
        .into_iter()
        .map(|row| (row["turnId"].as_str().unwrap().to_owned(), row))
        .collect();
    assert_decision(&rows["response-main-first"], "github.com/acme/repo#8");
    for (name, expected) in [
        ("main-later", "github.com/acme/repo#8"),
        ("wrong-thread", "github.com/acme/repo#8"),
        ("wrong-turn", "github.com/acme/repo#8"),
        ("failed-status", "github.com/acme/repo#8"),
        ("nonzero-exit", "github.com/acme/repo#8"),
        ("branch-first", "github.com/acme/repo#7"),
        ("jira", "jira:PROJ-7"),
        ("live-origin", "github.com/other/repo#42"),
        ("off-repo", "unattributed"),
        ("conflicting-contexts", "unattributed"),
        ("branch-later", "unattributed"),
        ("missing-remote", "unattributed"),
        ("sibling", "unattributed"),
        ("opaque", "unattributed"),
        ("nested", "unattributed"),
        ("conflicting-number", "unattributed"),
        ("zero-led", "unattributed"),
        ("traversal", "unattributed"),
        ("nonlocal-uri", "unattributed"),
        ("fork-only", "unattributed"),
    ] {
        assert_decision(&rows[&format!("response-{name}")], expected);
    }
    assert_eq!(rows.len(), 21);
    assert_eq!(
        rows["response-live-origin"]["repository"],
        json!("github.com/acme/repo")
    );
    assert_eq!(
        rows["response-live-origin"]["repositoryRule"],
        json!("remote")
    );
    rows.get_mut("response-main-first")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("codexWorkItem");
    assert_eq!(
        rows["response-main-first"],
        expected_payload(
            "response-main-first",
            Some("github.com/Acme/Repo"),
            "remote"
        )
    );

    let stored = store_text(&data);
    assert_eq!(cursor_readers(&data), [5]);
    // The store as a reader-4 run left it: response-main-first without its decision.
    let store = Connection::open(data.join(STORE_FILE)).unwrap();
    store
        .execute("UPDATE transcripts SET reader = 4", [])
        .unwrap();
    store
        .execute(
            "UPDATE turns SET codex_work_item = NULL WHERE turn_id = 'response-main-first'",
            [],
        )
        .unwrap();
    regenerate_both(&claude, &codex, &home, &data);
    assert_eq!(
        store_text(&data),
        stored,
        "a matching reader-4 cursor backfills the decision"
    );
    let index_text = cursor_text(&data);
    assert_eq!(cursor_readers(&data), [5]);

    let all_time: crate::usage::summary::UsageQuery = serde_json::from_value(json!({
        "zone": [{ "fromMs": 0, "offsetMs": 0 }],
        "range": { "kind": "all" }, "today": "2026-09-30", "runtime": null,
        "repository": { "kind": "all" }, "branch": { "kind": "all" },
        "comparisonCost": false, "baseline": null, "comparison": null, "costDay": null,
        "session": null, "sessionLimit": null, "pullRequests": null, "workItems": null,
    }))
    .unwrap();
    let custody_outputs = |stored: &str, index_text: &str| {
        let conn = rusqlite::Connection::open(data.join(STORE_FILE)).unwrap();
        let extent = crate::usage::summary::usage_extent(&conn).unwrap();
        let summary = crate::usage::summary::usage_summary(&conn, &all_time).unwrap();
        [
            ("ledger", stored.to_owned()),
            ("extent answer", serde_json::to_string(&extent).unwrap()),
            ("summary answer", serde_json::to_string(&summary).unwrap()),
            ("cursors", index_text.to_owned()),
            ("diagnostics", diagnostics.lines().join("\n")),
        ]
    };
    let outputs = custody_outputs(&stored, &index_text);
    let extent: Value = serde_json::from_str(&outputs[1].1).unwrap();
    assert!(
        extent["turns"].as_i64().unwrap() >= 1,
        "the extent answer counts the Turn"
    );
    for (_, output) in outputs {
        for sentinel in [
            "SYNTHETIC-CREDENTIAL",
            "SYNTHETIC-QUERY",
            "SYNTHETIC-FRAGMENT",
            "SYNTHETIC-COMMAND",
            "SYNTHETIC-RESULT",
            OFF_REPO,
            "/foreign/execution-only",
        ] {
            assert!(
                !output.contains(sentinel),
                "raw evidence was retained: {sentinel}"
            );
        }
    }

    for reversed in [false, true] {
        let copies = tmp.0.join(format!("copies-{reversed}"));
        let pair = copies.join("sessions");
        let (first, second) = if reversed { ("z", "a") } else { ("a", "z") };
        let direct = header(MAIN_ID, STARTUP_JOB, "main", Some(ACME));
        let other = header(MAIN_ID, STARTUP_JOB, "main", Some(OTHER));
        for (name, payload, turn) in [
            (first, direct.clone(), "original"),
            (second, replay.clone(), "original"),
            (first, direct, "tie"),
            (second, other, "tie"),
        ] {
            write_rollout(
                &pair,
                &format!("{name}-{turn}"),
                &[
                    meta(payload),
                    context(turn, STARTUP_JOB),
                    record(turn, turn),
                ],
            );
        }
        let rebuilt = copies.join("data");
        regenerate_both(&claude, &copies, &home, &rebuilt);
        let rows = stored_turns(&rebuilt);
        assert_eq!(rows.len(), 2);
        for (mut row, (response, expected, repository, rule)) in rows.into_iter().zip([
            (
                "original",
                "github.com/acme/repo#8",
                "github.com/Acme/Repo",
                "remote",
            ),
            ("tie", "unattributed", "github.com/Acme/Repo", "heuristic"),
        ]) {
            assert_decision(&row, expected);
            row.as_object_mut().unwrap().remove("codexWorkItem");
            assert_eq!(row, expected_payload(response, Some(repository), rule));
        }
    }

    const POSIX_BACKSLASH: &str = r"/work/jobs\8";
    const QUERY_MARKER: &str = "query-private-sentinel";
    const FRAGMENT_MARKER: &str = "fragment-private-sentinel";
    for (index, (name, startup, cwd, remote)) in [
        (
            "query-remote",
            STARTUP_JOB,
            STARTUP_JOB,
            format!("https://github.com:443?hint=/{QUERY_MARKER}/repo"),
        ),
        (
            "fragment-remote",
            STARTUP_JOB,
            STARTUP_JOB,
            format!("https://github.com:443#/{FRAGMENT_MARKER}/repo"),
        ),
        ("posix-turn", POSIX_JOB, POSIX_BACKSLASH, ACME.to_owned()),
        (
            "windows-turn",
            r"C:\work\jobs\8",
            "C:/work/jobs/8",
            ACME.to_owned(),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("019a3c00-0000-7000-8000-{:012}", index + 100);
        write_case(
            name,
            header(&id, startup, "main", Some(&remote)),
            vec![context(name, cwd), record(name, name)],
        );
    }
    let issue_thread = "019a3c00-0000-7000-8000-000000000104";
    let issue_cwd = "/worktrees/issue-41";
    let duplicate_command_cwd = "duplicate-command-cwd";
    let array_completion = "array-completion";
    write_case(
        "issue-worktree",
        header(
            issue_thread,
            issue_cwd,
            "main",
            Some("https://github.com/acme/repo"),
        ),
        vec![
            context("issue-worktree", issue_cwd),
            record("issue-worktree", "issue-worktree"),
            context(duplicate_command_cwd, issue_cwd),
            command(
                duplicate_command_cwd,
                issue_thread,
                duplicate_command_cwd,
                "completed",
                0,
                issue_cwd,
            )
            .replacen(r#""cwd":"#, r#""cwd":"/work/other","cwd":"#, 1),
            record(duplicate_command_cwd, duplicate_command_cwd),
            context(array_completion, issue_cwd),
            format!(
                r#"{{"timestamp":1,"type":"event_msg","payload":["item_completed","{issue_thread}","{array_completion}",{{"type":"CommandExecution","id":"command-{array_completion}","status":"completed","exit_code":0,"cwd":"{issue_cwd}","cwd":"/work/other"}}]}}"#,
            ),
            record(array_completion, array_completion),
        ],
    );
    let posix_command_id = "019a3c00-0000-7000-8000-000000000106";
    write_case(
        "posix-command",
        header(posix_command_id, POSIX_JOB, "main", Some(ACME)),
        vec![
            context("posix-command", POSIX_JOB),
            command(
                "posix-command",
                posix_command_id,
                "posix-command",
                "completed",
                0,
                POSIX_BACKSLASH,
            ),
            record("posix-command", "posix-command"),
        ],
    );
    let evidence_id = "019a3c00-0000-7000-8000-000000000105";
    write_case(
        "ambiguous-evidence",
        header(evidence_id, STARTUP_JOB, "main", Some(ACME)),
        vec![
            context("a-outside-checkout", OUTSIDE_CHECKOUT),
            record("a-outside-checkout", "shared-response"),
            context("z-inside-checkout", STARTUP_JOB),
            record_with_output("z-inside-checkout", "shared-response", 19),
            context("duplicate-cwd", STARTUP_JOB),
            format!(
                r#"{{"timestamp":"{TIMESTAMP}","type":"turn_context","payload":{{"turn_id":"duplicate-cwd","model":"{MODEL}","cwd":"{STARTUP_JOB}","cwd":"{OUTSIDE_CHECKOUT}"}}}}"#,
            ),
            record("duplicate-cwd", "duplicate-cwd"),
        ],
    );
    regenerate_both(&claude, &codex, &home, &data);
    let repair_rows = stored_turns(&data);
    let mut disclosed = Vec::new();
    for (surface, output) in custody_outputs(&store_text(&data), &cursor_text(&data)) {
        for marker in [QUERY_MARKER, FRAGMENT_MARKER] {
            if output.contains(marker) {
                disclosed.push((surface, marker));
            }
        }
    }

    fs::remove_file(main_rollout).unwrap();
    write_case(
        "fork-only",
        replay.clone(),
        vec![
            context("fork-only", STARTUP_JOB),
            record("fork-only", "response-fork-only"),
            context("main-first", STARTUP_JOB),
            record("main-first", "response-main-first"),
        ],
    );
    regenerate_both(&claude, &codex, &home, &data);
    let replay_rows = stored_turns(&data);
    let cases = [
        (&repair_rows, "query-remote", "unattributed", 7),
        (&repair_rows, "fragment-remote", "unattributed", 7),
        (&repair_rows, "posix-turn", "unattributed", 7),
        (&repair_rows, "posix-command", "unattributed", 7),
        (&repair_rows, "windows-turn", "github.com/acme/repo#8", 7),
        (&repair_rows, "shared-response", "unattributed", 19),
        (&repair_rows, "duplicate-cwd", "unattributed", 7),
        (&repair_rows, "duplicate-command-cwd", "unattributed", 7),
        (&repair_rows, array_completion, "github.com/acme/repo#41", 7),
        (&repair_rows, "issue-worktree", "github.com/acme/repo#41", 7),
        (
            &replay_rows,
            "response-main-first",
            "github.com/acme/repo#8",
            7,
        ),
    ];
    let observed = cases.map(|(rows, response, _, _)| {
        let decisions_and_counts: Vec<_> = rows
            .iter()
            .filter(|row| row["turnId"] == response)
            .map(|row| {
                json!([
                    row["codexWorkItem"],
                    row["inputTokens"],
                    row["outputTokens"],
                    row["cacheReadTokens"],
                    row["thinkingTokens"],
                    row["outputRecorded"],
                ])
            })
            .collect();
        (response, decisions_and_counts)
    });
    let expected = cases.map(|(_, response, work_item, output)| {
        (response, vec![json!([work_item, 70, output, 30, 2, true])])
    });
    let rule_of = |rows: &[Value], response: &str| {
        rows.iter()
            .filter(|row| row["turnId"] == response)
            .map(|row| (row["repository"].clone(), row["repositoryRule"].clone()))
            .collect::<Vec<_>>()
    };
    let repair_selection = rule_of(&repair_rows, "shared-response");
    assert!(
        !repair_selection.is_empty()
            && repair_selection
                .iter()
                .all(|(_, rule)| *rule != json!("remote")),
        "colliding keys with different checkouts keep no recorded remote"
    );
    assert_eq!(
        rule_of(&replay_rows, "response-main-first"),
        [(json!("github.com/Acme/Repo"), json!("remote"))],
        "a replay keeps the stored remote of the response it repeats"
    );
    let mut other_parent_replay = replay.clone();
    other_parent_replay["id"] = json!("019a3c00-0000-7000-8000-000000000005");
    other_parent_replay["session_id"] = json!(BRANCH_ID);
    other_parent_replay["forked_from_id"] = json!(BRANCH_ID);
    write_case(
        "fork-only",
        other_parent_replay,
        vec![
            context("main-first", STARTUP_JOB),
            record("main-first", "response-main-first"),
        ],
    );
    assert_eq!(
        rule_of(&replay_rows, "response-wrong-turn"),
        [(json!("github.com/Acme/Repo"), json!("remote"))],
        "the stored response a changed replay repeats at an absolute folder is remote"
    );
    let mut changed_remote_replay = replay.clone();
    changed_remote_replay["id"] = json!("019a3c00-0000-7000-8000-000000000006");
    write_case(
        "fork-changed-remote",
        changed_remote_replay,
        vec![
            context("wrong-turn", STARTUP_JOB),
            record_with_output("wrong-turn", "response-wrong-turn", 23),
        ],
    );
    write_case(
        "fork-changed-counts",
        replay,
        vec![
            context("main-later", ENCODED_JOB),
            record_with_output("main-later", "response-main-later", 23),
        ],
    );
    regenerate_both(&claude, &codex, &home, &data);
    let collision_rows = stored_turns(&data);
    let collisions = [
        ("response-main-first", BRANCH_ID, 7),
        ("response-main-later", MAIN_ID, 23),
    ];
    let observed_collisions = collisions.map(|(response, _, _)| {
        let matches: Vec<_> = collision_rows
            .iter()
            .filter(|row| row["turnId"] == response)
            .map(|row| json!([row["sessionId"], row["outputTokens"], row["codexWorkItem"]]))
            .collect();
        (response, matches)
    });
    let collision_selection = rule_of(&collision_rows, "response-main-later");
    assert!(
        !collision_selection.is_empty()
            && collision_selection
                .iter()
                .all(|(_, rule)| *rule != json!("remote")),
        "changed counts keep no stored remote"
    );
    let changed_remote_selection = rule_of(&collision_rows, "response-wrong-turn");
    assert!(
        !changed_remote_selection.is_empty()
            && changed_remote_selection
                .iter()
                .all(|(_, rule)| *rule != json!("remote")),
        "changed counts at an absolute folder keep no stored remote"
    );
    let expected_collisions = collisions.map(|(response, session, output)| {
        (response, vec![json!([session, output, "unattributed"])])
    });
    assert_eq!(
        (observed, disclosed.as_slice(), observed_collisions),
        (expected, &[][..], expected_collisions),
        "recorded work items and response counts, private markers, and replay collisions",
    );
}

const CONVERSATION_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONVERSATION_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONVERSATION_C: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CONVERSATION_D: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const JOB_6: &str = "repo/.claude/worktrees/job-6";

// The conversation list's rows for A to D: A in `repo`, B a subagent of A in its job worktree,
// C a bare folder name, and D a name carrying credentials.
fn summary_rows(home: &Path) -> Vec<(String, String, String)> {
    let uris = |folder: &str| {
        json!([url::Url::from_directory_path(home.join(folder))
            .unwrap()
            .to_string()])
        .to_string()
    };
    vec![
        (CONVERSATION_A.into(), uris("repo"), String::new()),
        (CONVERSATION_B.into(), uris(JOB_6), CONVERSATION_A.into()),
        (
            CONVERSATION_C.into(),
            r#"["file://repo"]"#.into(),
            String::new(),
        ),
        (
            CONVERSATION_D.into(),
            r#"["file://alice:MARKER-SECRET@repo"]"#.into(),
            String::new(),
        ),
    ]
}

fn write_summary_rows(home: &Path, rows: &[(String, String, String)], shape: Summaries) {
    let rows: Vec<_> = rows
        .iter()
        .map(|(id, uris, parent)| (id.as_str(), uris.as_str(), parent.as_str()))
        .collect();
    write_summaries(home, &rows, shape);
}

fn turns_by_id(data: &Path) -> BTreeMap<String, Value> {
    stored_turns(data)
        .into_iter()
        .map(|row| (row["turnId"].as_str().unwrap().to_string(), row))
        .collect()
}

fn turn<'a>(turns: &'a BTreeMap<String, Value>, conversation: &str, step: u64) -> &'a Value {
    let id = format!("{conversation}:{step}");
    turns.get(&id).unwrap_or_else(|| panic!("no row for {id}"))
}

fn fields(row: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .map(|&key| (key.into(), row[key].clone()))
            .collect(),
    )
}

const ATTRIBUTION: [&str; 5] = [
    "workingDirectory",
    "repository",
    "repositoryRule",
    "branch",
    "thread",
];

fn wire(status: &UsageStatus, key: &str) -> Value {
    serde_json::to_value(status).unwrap()[key].clone()
}

struct AntigravityRun {
    tmp: TempDir,
    home: PathBuf,
    status: UsageStatus,
    turns: BTreeMap<String, Value>,
}

// One run over a fresh Antigravity home whose conversation list holds all four rows in `shape`,
// after `arrange` has changed the home.
fn antigravity_run(shape: Summaries, arrange: impl FnOnce(&Path)) -> AntigravityRun {
    let (tmp, home) = antigravity_home();
    write_summary_rows(&home, &summary_rows(&home), shape);
    arrange(&home);
    let data = tmp.0.join("data");
    let status = regenerate_into(&home.join(".claude"), &home, &data, None);
    let turns = turns_by_id(&data);
    AntigravityRun {
        tmp,
        home,
        status,
        turns,
    }
}

fn append_line(path: &Path, line: &str) {
    let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
    io::Write::write_all(&mut file, format!("{line}\n").as_bytes()).unwrap();
}

fn antigravity_transcript(home: &Path, conversation: &str) -> PathBuf {
    home.join(format!(
        ".gemini/antigravity-cli/brain/{conversation}/.system_generated/logs/transcript.jsonl"
    ))
}

#[test]
fn store_reads_antigravity_planner_responses_as_turns() {
    let run = antigravity_run(Summaries::Table, |_| {});
    let expected = [
        (
            CONVERSATION_A,
            1,
            "gemini-4-neon-high",
            "2026-12-01T10:00:00Z",
            1000_u64,
            10000,
            2000,
        ),
        (
            CONVERSATION_A,
            3,
            "claude-opus-5-5-high",
            "2026-12-01T10:05:00Z",
            1000,
            10000,
            1000,
        ),
        (
            CONVERSATION_A,
            6,
            "gemini-4-neon-high",
            "2026-12-01T10:08:00Z",
            9_007_199_254_740_991,
            0,
            1,
        ),
        (
            CONVERSATION_B,
            1,
            "gemini-3.8-flash-high",
            "2026-12-31T10:00:00Z",
            1000,
            1000,
            1000,
        ),
        (
            CONVERSATION_C,
            1,
            "gemini-4-hydrogen-xhigh",
            "2026-12-01T11:00:00Z",
            2000,
            4000,
            1000,
        ),
        (
            CONVERSATION_D,
            1,
            "gemini-4-hydrogen-tiered-high",
            "2026-12-01T12:00:00Z",
            100,
            0,
            100,
        ),
    ];
    assert_eq!(
        run.turns.keys().cloned().collect::<BTreeSet<_>>(),
        expected
            .iter()
            .map(|(conversation, step, ..)| format!("{conversation}:{step}"))
            .collect::<BTreeSet<_>>(),
        "the Antigravity Turns stored"
    );
    for (conversation, step, model, timestamp, input, cache_read, output) in expected {
        assert_eq!(
            fields(
                turn(&run.turns, conversation, step),
                &[
                    "runtime",
                    "sessionId",
                    "model",
                    "timestamp",
                    "inputTokens",
                    "cacheReadTokens",
                    "outputTokens",
                    "thinkingTokens",
                    "cacheWrite5mTokens",
                    "cacheWrite1hTokens",
                    "cacheWriteTokens",
                ]
            ),
            json!({
                "runtime": "antigravity",
                "sessionId": conversation,
                "model": model,
                "timestamp": timestamp,
                "inputTokens": input,
                "cacheReadTokens": cache_read,
                "outputTokens": output,
                "thinkingTokens": null,
                "cacheWrite5mTokens": null,
                "cacheWrite1hTokens": null,
                "cacheWriteTokens": null,
            }),
            "{conversation}:{step}"
        );
    }
    assert_eq!(counts(&run.status), (6, 4, 1, 1));
    assert_eq!(wire(&run.status, "antigravityFound"), json!(true));
    assert_eq!(wire(&run.status, "antigravityWorkspaces"), json!("read"));
    assert_eq!(
        wire(&run.status, "antigravityFolder"),
        json!(path_text(&run.home.join(".gemini/antigravity-cli")))
    );
}

#[test]
fn store_antigravity_workspace_sets_folder_thread_and_job_branch() {
    let run = antigravity_run(Summaries::Table, |_| {});
    let in_repo = json!({
        "workingDirectory": ledger_folder(&run.home.join("repo")),
        "repository": "github.com/acme/repo",
        "repositoryRule": "remote",
        "branch": null,
        "thread": "main",
    });
    for step in [1, 3] {
        assert_eq!(
            fields(turn(&run.turns, CONVERSATION_A, step), &ATTRIBUTION),
            in_repo,
            "A:{step}"
        );
    }
    assert_eq!(
        fields(turn(&run.turns, CONVERSATION_B, 1), &ATTRIBUTION),
        json!({
            "workingDirectory": ledger_folder(&run.home.join(JOB_6)),
            "repository": "github.com/acme/repo",
            "repositoryRule": "remote",
            "branch": "job/6",
            "thread": "subagent",
        })
    );
    assert_eq!(
        fields(
            turn(&run.turns, CONVERSATION_C, 1),
            &["workingDirectory", "repositoryRule", "repository"]
        ),
        json!({
            "workingDirectory": "repo",
            "repositoryRule": "heuristic",
            "repository": "github.com/acme/repo",
        })
    );
    assert_eq!(
        fields(
            turn(&run.turns, CONVERSATION_D, 1),
            &["workingDirectory", "repositoryRule"]
        ),
        json!({"workingDirectory": "", "repositoryRule": "unattributed"})
    );
    assert!(!store_text(&run.tmp.0.join("data")).contains("MARKER-SECRET"));
}

#[test]
fn store_antigravity_keeps_verified_attribution_on_replay() {
    let (tmp, home) = antigravity_home();
    let data = tmp.0.join("data");
    let rows = summary_rows(&home);
    let run = || {
        let status = regenerate_into(&home.join(".claude"), &home, &data, None);
        (status, turns_by_id(&data))
    };
    let folder_and_rule = |turns: &BTreeMap<String, Value>| {
        fields(
            turn(turns, CONVERSATION_C, 1),
            &["workingDirectory", "repositoryRule"],
        )
    };
    let without_c: Vec<_> = rows
        .iter()
        .filter(|(id, ..)| id != CONVERSATION_C)
        .cloned()
        .collect();
    write_summary_rows(&home, &without_c, Summaries::Table);
    let (_, turns) = run();
    assert_eq!(
        folder_and_rule(&turns),
        json!({"workingDirectory": "", "repositoryRule": "unattributed"}),
        "run 1, C:1"
    );

    write_summary_rows(&home, &rows, Summaries::Table);
    let (_, turns) = run();
    assert_eq!(
        folder_and_rule(&turns),
        json!({"workingDirectory": "repo", "repositoryRule": "heuristic"}),
        "run 2, C:1"
    );

    fs::remove_dir_all(home.join(JOB_6)).unwrap();
    append_line(
        &antigravity_transcript(&home, CONVERSATION_A),
        r#"{"type":"PLANNER_RESPONSE","step_index":8,"created_at":"2026-12-02T10:00:00Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":0,"output_tokens":10}"#,
    );
    append_line(
        &antigravity_transcript(&home, CONVERSATION_B),
        r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-12-31T11:00:00Z","model":"gemini-3.8-flash-high","input_tokens":100,"cache_read_tokens":0,"output_tokens":10}"#,
    );
    fs::write(
        home.join(".gemini/antigravity-cli/conversation_summaries.db"),
        "not a database",
    )
    .unwrap();
    let (status, turns) = run();
    assert_eq!(wire(&status, "antigravityWorkspaces"), json!("unreadable"));
    let in_repo = json!({
        "workingDirectory": ledger_folder(&home.join("repo")),
        "repositoryRule": "remote",
        "repository": "github.com/acme/repo",
        "branch": null,
    });
    let in_job_6 = json!({
        "workingDirectory": ledger_folder(&home.join(JOB_6)),
        "repository": "github.com/acme/repo",
        "repositoryRule": "remote",
        "branch": "job/6",
        "thread": "subagent",
    });
    for step in [1, 8] {
        assert_eq!(
            fields(
                turn(&turns, CONVERSATION_A, step),
                &["workingDirectory", "repositoryRule", "repository", "branch"]
            ),
            in_repo,
            "run 3, A:{step}"
        );
    }
    for step in [1, 2] {
        assert_eq!(
            fields(turn(&turns, CONVERSATION_B, step), &ATTRIBUTION),
            in_job_6,
            "run 3, B:{step}"
        );
    }

    write_summary_rows(&home, &rows, Summaries::Table);
    append_line(
        &antigravity_transcript(&home, CONVERSATION_B),
        r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-12-31T12:00:00Z","model":"gemini-3.8-flash-high","input_tokens":100,"cache_read_tokens":0,"output_tokens":10}"#,
    );
    let (status, turns) = run();
    assert_eq!(wire(&status, "antigravityWorkspaces"), json!("read"));
    assert_eq!(
        fields(turn(&turns, CONVERSATION_B, 3), &ATTRIBUTION),
        in_job_6,
        "run 4, B:3"
    );
}

#[test]
fn store_antigravity_leaves_a_conversation_listed_with_two_folders_unattributed() {
    let (tmp, home) = antigravity_home();
    let mut rows = summary_rows(&home);
    rows.push((
        CONVERSATION_B.into(),
        rows[0].1.clone(),
        CONVERSATION_A.into(),
    ));
    rows.push(rows[2].clone());
    write_summary_rows(&home, &rows, Summaries::Table);
    let data = tmp.0.join("data");
    let status = regenerate_into(&home.join(".claude"), &home, &data, None);
    let turns = turns_by_id(&data);
    assert_eq!(
        fields(
            turn(&turns, CONVERSATION_B, 1),
            &["workingDirectory", "repositoryRule", "branch"]
        ),
        json!({"workingDirectory": "", "repositoryRule": "unattributed", "branch": null}),
        "B is listed in job-6 and in repo"
    );
    assert_eq!(
        fields(
            turn(&turns, CONVERSATION_C, 1),
            &["workingDirectory", "repositoryRule"]
        ),
        json!({"workingDirectory": "repo", "repositoryRule": "heuristic"}),
        "C is listed twice alike"
    );
    assert_eq!(
        turn(&turns, CONVERSATION_A, 1)["workingDirectory"],
        json!(ledger_folder(&home.join("repo")))
    );
    assert_eq!(wire(&status, "antigravityWorkspaces"), json!("read"));
    assert_eq!(counts(&status), (6, 4, 1, 2));
}

#[test]
fn antigravity_rows_carry_no_conversation_text() {
    let no_marker = |run: &AntigravityRun, arm: &str| {
        let data = run.tmp.0.join("data");
        for file in [STORE_FILE.to_owned(), format!("{STORE_FILE}-wal")] {
            let bytes = fs::read(data.join(&file)).unwrap_or_default();
            assert!(
                !bytes.windows(6).any(|window| window == b"MARKER"),
                "{arm}: {file}"
            );
        }
        assert!(!store_text(&data).contains("MARKER"), "{arm}: export");
    };
    let folder_of_a =
        |run: &AntigravityRun| turn(&run.turns, CONVERSATION_A, 1)["workingDirectory"].clone();

    let table = antigravity_run(Summaries::Table, |_| {});
    assert_eq!(
        folder_of_a(&table),
        json!(ledger_folder(&table.home.join("repo"))),
        "table"
    );
    assert_eq!(
        wire(&table.status, "antigravityWorkspaces"),
        json!("read"),
        "table"
    );
    no_marker(&table, "table");

    for (shape, arm) in [
        (Summaries::View, "view"),
        (Summaries::GeneratedParent, "generated parent"),
    ] {
        let run = antigravity_run(shape, |_| {});
        assert_eq!(
            wire(&run.status, "antigravityWorkspaces"),
            json!("unreadable"),
            "{arm}"
        );
        assert_eq!(folder_of_a(&run), json!(""), "{arm}");
        no_marker(&run, arm);
    }
}

#[cfg(unix)]
#[test]
fn store_antigravity_ignores_linked_folders() {
    use std::os::unix::fs::symlink;

    let is_antigravity = |row: &Value| row["runtime"] == "antigravity";

    let linked_conversation = antigravity_run(Summaries::Table, |home| {
        copy_tree(
            &home.join(format!(".gemini/antigravity-cli/brain/{CONVERSATION_B}")),
            &home.join("outside"),
        );
        symlink(
            home.join("outside"),
            home.join(".gemini/antigravity-cli/brain/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"),
        )
        .unwrap();
    });
    turn(&linked_conversation.turns, CONVERSATION_A, 1);
    assert!(
        !linked_conversation
            .turns
            .keys()
            .any(|id| id.starts_with("eeeeeeee-")),
        "a linked conversation folder is not read"
    );

    let linked_brain = antigravity_run(Summaries::Table, |home| {
        let root = home.join(".gemini/antigravity-cli");
        fs::rename(root.join("brain"), root.join("brain-real")).unwrap();
        symlink(root.join("brain-real"), root.join("brain")).unwrap();
    });
    assert!(
        !linked_brain.turns.values().any(is_antigravity),
        "linked brain"
    );
    assert_eq!(wire(&linked_brain.status, "antigravityFound"), json!(false));

    let linked_gemini = antigravity_run(Summaries::Table, |home| {
        fs::rename(home.join(".gemini"), home.join("gemini-real")).unwrap();
        symlink(home.join("gemini-real"), home.join(".gemini")).unwrap();
    });
    assert!(
        !linked_gemini.turns.values().any(is_antigravity),
        "linked .gemini"
    );
    assert_eq!(
        wire(&linked_gemini.status, "antigravityFound"),
        json!(false)
    );
    assert_eq!(
        wire(&linked_gemini.status, "antigravityWorkspaces"),
        json!("unreadable")
    );

    let linked_database = antigravity_run(Summaries::Table, |home| {
        let database = home.join(".gemini/antigravity-cli/conversation_summaries.db");
        let outside = home.join("outside/conversation_summaries.db");
        fs::create_dir_all(home.join("outside")).unwrap();
        fs::rename(&database, &outside).unwrap();
        symlink(&outside, &database).unwrap();
    });
    assert_eq!(
        turn(&linked_database.turns, CONVERSATION_A, 1)["workingDirectory"],
        json!(""),
        "linked database"
    );
    assert_eq!(
        wire(&linked_database.status, "antigravityWorkspaces"),
        json!("unreadable")
    );
}

#[cfg(unix)]
#[test]
fn store_antigravity_refuses_links_swapped_after_discovery() {
    use crate::usage::antigravity::read_workspaces;
    use crate::usage::discovery::antigravity_transcript_paths;
    use std::os::unix::fs::symlink;

    let (_tmp, home) = antigravity_home();
    write_summary_rows(&home, &summary_rows(&home), Summaries::Table);
    let paths = antigravity_transcript_paths(&home);

    let root = home.join(".gemini/antigravity-cli");
    let logs = root.join(format!("brain/{CONVERSATION_A}/.system_generated/logs"));
    fs::rename(&logs, logs.with_file_name("logs-real")).unwrap();
    symlink(logs.with_file_name("logs-real"), &logs).unwrap();
    let database = root.join("conversation_summaries.db");
    let outside = home.join("outside/conversation_summaries.db");
    fs::create_dir_all(home.join("outside")).unwrap();
    let transcript = antigravity_transcript(&home, CONVERSATION_C);
    let outside_transcript = home.join("outside/transcript.jsonl");
    fs::rename(&transcript, &outside_transcript).unwrap();
    symlink(&outside_transcript, &transcript).unwrap();
    fs::rename(&database, &outside).unwrap();
    symlink(&outside, &database).unwrap();

    let yields = read_transcripts(&paths, &mut TurnCopies::default(), &home).unwrap();
    let yield_of = |conversation: &str| {
        let folder = root.join(format!("brain/{conversation}"));
        let index = paths
            .iter()
            .position(|(_, path)| path.starts_with(&folder))
            .unwrap_or_else(|| panic!("{conversation} was not discovered"));
        &yields[index]
    };
    assert!(
        yield_of(CONVERSATION_A).turn_ids.is_empty(),
        "A's transcript is not read through its linked logs folder"
    );
    assert!(
        yield_of(CONVERSATION_C).turn_ids.is_empty(),
        "C's transcript is not read through a link swapped in for the file itself"
    );
    assert!(
        yield_of(CONVERSATION_B)
            .turn_ids
            .contains(&format!("{CONVERSATION_B}:1")),
        "B's transcript is still read"
    );
    assert_eq!(read_workspaces(&home).status, "unreadable");
}

#[test]
fn store_with_only_antigravity_folder_succeeds() {
    let (tmp, home) = antigravity_home();
    write_summary_rows(&home, &summary_rows(&home), Summaries::Table);
    let claude = home.join(".claude");
    fs::remove_dir_all(&claude).unwrap();
    let data = tmp.0.join("data");
    regenerate(
        &claude,
        &no_codex(&home),
        &home,
        &data,
        None,
        &TelemetryListener::default(),
        write_atomically,
        save,
    )
    .expect("regenerate succeeds with only the Antigravity folder");
    turn(&turns_by_id(&data), CONVERSATION_A, 1);
}

#[cfg(unix)]
#[test]
fn store_antigravity_refuses_a_pipe_swapped_after_discovery() {
    use crate::usage::antigravity::read_workspaces;
    use crate::usage::discovery::antigravity_transcript_paths;
    use std::time::Duration;

    let (_tmp, home) = antigravity_home();
    write_summary_rows(&home, &summary_rows(&home), Summaries::Table);
    let paths = antigravity_transcript_paths(&home);

    let root = home.join(".gemini/antigravity-cli");
    let swap_for_pipe = |path: &Path| {
        fs::remove_file(path).unwrap();
        let c_path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: c_path is a valid NUL-terminated path that outlives the call.
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
    };
    swap_for_pipe(&antigravity_transcript(&home, CONVERSATION_A));
    swap_for_pipe(&root.join("conversation_summaries.db"));

    let (sender, receiver) = std::sync::mpsc::channel();
    let (thread_paths, thread_home) = (paths.clone(), home.clone());
    std::thread::spawn(move || {
        let yields = read_transcripts(&thread_paths, &mut TurnCopies::default(), &thread_home);
        sender.send((yields, read_workspaces(&thread_home).status))
    });
    // Opening a pipe with no writer never returns, so a read that reaches one fails here instead
    // of hanging.
    let (yields, workspaces) = receiver
        .recv_timeout(Duration::from_secs(30))
        .expect("Antigravity read blocked on a pipe");
    let yields = yields.unwrap();
    let yield_of = |conversation: &str| {
        let folder = root.join(format!("brain/{conversation}"));
        let index = paths
            .iter()
            .position(|(_, path)| path.starts_with(&folder))
            .unwrap_or_else(|| panic!("{conversation} was not discovered"));
        &yields[index]
    };
    assert!(
        yield_of(CONVERSATION_A).turn_ids.is_empty(),
        "A's transcript is not read through a pipe"
    );
    assert!(
        yield_of(CONVERSATION_B)
            .turn_ids
            .contains(&format!("{CONVERSATION_B}:1")),
        "B's transcript is still read"
    );
    assert_eq!(workspaces, "unreadable");
}

#[cfg(unix)]
#[test]
fn store_antigravity_fails_on_an_unreadable_transcript_and_reads_it_once_readable() {
    use std::os::unix::fs::PermissionsExt;

    let (tmp, home) = antigravity_home();
    write_summary_rows(&home, &summary_rows(&home), Summaries::Table);
    let transcript = antigravity_transcript(&home, CONVERSATION_C);
    let data = tmp.0.join("data");
    let run = || {
        regenerate(
            &home.join(".claude"),
            &no_codex(&home),
            &home,
            &data,
            None,
            &TelemetryListener::default(),
            write_atomically,
            save,
        )
    };
    fs::set_permissions(&transcript, fs::Permissions::from_mode(0o000)).unwrap();
    assert!(
        fs::read(&transcript).is_err(),
        "the test needs a user that file permissions bind, not root"
    );
    let failed = run();
    fs::set_permissions(&transcript, fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(
        serde_json::to_value(failed.unwrap_err()).unwrap(),
        json!({"kind": "io", "error": "PermissionDenied"})
    );
    assert!(
        !data.exists(),
        "nothing is written while a transcript cannot be read"
    );
    run().expect("regenerate succeeds once the transcript is readable");
    turn(&turns_by_id(&data), CONVERSATION_C, 1);
}

// A Codex rollout of one Turn in `cwd`, whose header records `remote` for the checkout.
fn write_recorded_rollout(rollouts: &Path, id: &str, cwd: &str, remote: &str) {
    const TIMESTAMP: &str = "2026-09-11T10:00:00.000Z";
    let response = format!("response-{id}");
    write_rollout(
        rollouts,
        id,
        &[
            rollout_json(
                Some(TIMESTAMP),
                "session_meta",
                json!({
                    "id": id, "cwd": cwd, "source": "cli", "thread_source": "user",
                    "git": {"branch": "main", "repository_url": remote},
                }),
            ),
            rollout_json(
                Some(TIMESTAMP),
                "turn_context",
                json!({"turn_id": id, "model": "gpt-5.4-mini", "cwd": cwd}),
            ),
            rollout_json(
                Some(TIMESTAMP),
                "token_usage_record",
                json!({
                    "turn_id": id,
                    "response_id": response,
                    "usage": {
                        "input_tokens": 100,
                        "cached_input_tokens": 30,
                        "output_tokens": 7,
                        "reasoning_output_tokens": 2,
                    },
                }),
            ),
        ],
    );
}

fn stored_turn(data: &Path, id: &str) -> Value {
    let response = format!("response-{id}");
    stored_turns(data)
        .into_iter()
        .find(|row| row["turnId"] == response)
        .unwrap_or_else(|| panic!("no row for {response}"))
}

#[test]
fn codex_recorded_repository_keeps_the_live_spelling() {
    use crate::usage::test_support::git_origin;

    const ORIGIN: &str = "https://github.com/ExampleOrg/ProjectName.git";
    const LIVE_ID: &str = "019a3c00-0000-7000-8000-000000000001";
    const GONE_ID: &str = "019a3c00-0000-7000-8000-000000000002";

    let tmp = TempDir::new("codex-recorded-spelling");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let rollouts = home.join(".codex/sessions");
    let live = home.join("live");
    git_origin(&live, ORIGIN);
    let gone = home.join("gone/jobs/8");
    write_recorded_rollout(&rollouts, LIVE_ID, &path_text(&live), ORIGIN);
    write_recorded_rollout(&rollouts, GONE_ID, &path_text(&gone), ORIGIN);
    regenerate_both(&home.join(".claude"), &home.join(".codex"), &home, &data);
    let live_row = stored_turn(&data, LIVE_ID);
    let gone_row = stored_turn(&data, GONE_ID);
    assert_eq!(
        (
            live_row["repository"].clone(),
            live_row["repositoryRule"].clone()
        ),
        (json!("github.com/ExampleOrg/ProjectName"), json!("remote")),
    );
    assert_eq!(
        (
            gone_row["repository"].clone(),
            gone_row["repositoryRule"].clone()
        ),
        (json!("github.com/ExampleOrg/ProjectName"), json!("remote")),
        "a deleted folder keeps the spelling the live lookup gives the same origin"
    );
    assert_eq!(
        gone_row["codexWorkItem"],
        json!("github.com/exampleorg/projectname#8")
    );
}

#[test]
fn codex_file_url_folder_gets_no_recorded_remote() {
    use crate::usage::test_support::git_origin;

    const ID: &str = "019a3c00-0000-7000-8000-000000000001";

    let tmp = TempDir::new("codex-file-url");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let checkout = home.join("checkout");
    git_origin(&checkout, "https://github.com/acme/live.git");
    let cwd = format!("file://{}", path_text(&checkout));
    write_recorded_rollout(
        &home.join(".codex/sessions"),
        ID,
        &cwd,
        "git@github.com:other/recorded.git",
    );
    regenerate_both(&home.join(".claude"), &home.join(".codex"), &home, &data);
    let row = stored_turn(&data, ID);
    assert_ne!(
        (row["repository"].clone(), row["repositoryRule"].clone()),
        (json!("github.com/other/recorded"), json!("remote")),
        "a file-URL folder is no folder in no repository, so the recorded remote does not apply"
    );
}

// A Windows drive path is not absolute on this system, which is what this test relies on.
#[cfg(unix)]
#[test]
fn codex_windows_folder_read_elsewhere_gets_no_recorded_remote() {
    const ID: &str = "019a3c00-0000-7000-8000-000000000001";

    let tmp = TempDir::new("codex-windows-folder");
    let home = tmp.home();
    let data = tmp.0.join("data");
    write_recorded_rollout(
        &home.join(".codex/sessions"),
        ID,
        r"C:\work\jobs\8",
        "git@github.com:other/recorded.git",
    );
    regenerate_both(&home.join(".claude"), &home.join(".codex"), &home, &data);
    let row = stored_turn(&data, ID);
    assert_ne!(
        row["repositoryRule"],
        json!("remote"),
        "a Windows drive folder is not absolute on this system, so the recorded remote does not apply"
    );
}

#[test]
fn codex_unplain_folder_gets_no_recorded_remote() {
    const ID: &str = "019a3c00-0000-7000-8000-000000000001";

    let tmp = TempDir::new("codex-unplain-folder");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let cwd = format!("{}/gone//jobs/8", path_text(&home));
    write_recorded_rollout(
        &home.join(".codex/sessions"),
        ID,
        &cwd,
        "git@github.com:other/recorded.git",
    );
    regenerate_both(&home.join(".claude"), &home.join(".codex"), &home, &data);
    let row = stored_turn(&data, ID);
    assert_ne!(
        row["repositoryRule"],
        json!("remote"),
        "a folder with a repeated separator is not in plain spelling, so the recorded remote does not apply"
    );
}
