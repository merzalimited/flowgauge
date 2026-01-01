use super::*;
use crate::test_support::TempDir;
use crate::usage::store::serialise_usage_file;
use crate::usage::test_support::{
    codex_fixture_run, expected_file, fixture_home, path_text, read_all, read_session, rejected,
    turn_line, with_stop_reason, UsageRead, UNSAFE_COUNT,
};
use serde_json::{json, Value};

fn all_text(folder: &Path, text: &mut String) {
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            all_text(&path, text);
        } else {
            text.push_str(&fs::read_to_string(&path).unwrap());
        }
    }
}

// The fixture transcripts read with no known remotes from a store.
fn fixture_run() -> (TempDir, String, UsageRead) {
    let (tmp, home) = fixture_home();
    let usage = read_all(&home.join(".claude"), &home, &[]);
    (tmp, path_text(&home), usage)
}

#[test]
fn parser_matches_expected_file() {
    let (_tmp, home, usage) = fixture_run();
    assert_eq!(
        serialise_usage_file(None, &usage.rows),
        expected_file(Path::new(&home))
    );
    // Skipped: the malformed line and the non-integer usage line. Unkeyed: the line with no
    // requestId. The synthetic line and the lines that are not assistant turns are neither.
    assert_eq!(rejected(&usage), (2, 1));
}

#[test]
fn parser_output_carries_no_sentinel() {
    let (tmp, home, usage) = fixture_run();
    let codex = codex_fixture_run(Path::new(&home));
    // Positive control: the sentinels are in what each parser read, so their absence below is
    // the parser's doing and not the fixture's.
    let mut read = String::new();
    all_text(&tmp.0, &mut read);
    for sentinel in [
        "SENTINEL-CONTENT-PROMPT",
        "SENTINEL-CONTENT-REPLY",
        "SENTINEL-CONTENT-TOOL-INPUT",
        "SENTINEL-CONTENT-TOOL-OUTPUT",
        "SENTINEL-CONTENT-META-DESCRIPTION",
        "SENTINEL-CONTENT-WORKFLOW-REPLY",
        "x-access-token:SENTINEL-SECRET@github.com",
    ] {
        assert!(read.contains(sentinel), "the fixture carries {sentinel}");
    }
    let mut codex_read = String::new();
    all_text(&Path::new(&home).join(".codex"), &mut codex_read);
    for sentinel in [
        "SENTINEL-CONTENT-CODEX-INSTRUCTIONS",
        "SENTINEL-CONTENT-CODEX-TURN-INSTRUCTIONS",
        "SENTINEL-CONTENT-CODEX-PROMPT",
        "SENTINEL-CONTENT-CODEX-REPLY",
        "SENTINEL-CONTENT-CODEX-TOOL-CALL",
        "SENTINEL-CONTENT-CODEX-TOOL-OUTPUT",
        "SENTINEL-CONTENT-CODEX-AGENT-MESSAGE",
        "SENTINEL-CONTENT-CODEX-COMPACTED",
        "SENTINEL-CONTENT-CODEX-GUARDIAN-INSTRUCTIONS",
        "SENTINEL-CONTENT-CODEX-REVIEW-REQUEST",
        "SENTINEL-CONTENT-CODEX-REVIEW-VERDICT",
        "\"repository_url\":\"https://x-access-token:SENTINEL-SECRET@",
    ] {
        assert!(
            codex_read.contains(sentinel),
            "the Codex fixture carries {sentinel}"
        );
    }

    let keys = |object: &serde_json::Map<String, Value>| {
        let mut keys: Vec<String> = object.keys().cloned().collect();
        keys.sort();
        keys
    };
    for (usage, turns) in [(&usage, 11), (&codex, 10)] {
        let file = serialise_usage_file(None, &usage.rows);
        assert!(
            file.contains("\"repository\":\"github.com/o/r\""),
            "the tokenised remote resolved"
        );
        assert!(!file.contains("SENTINEL-"), "{file}");

        let mut lines = file.lines();
        let header = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(keys(&header), ["displayName", "kind", "schema"]);
        let mut rows = 0;
        for line in lines {
            let row: serde_json::Map<String, Value> = serde_json::from_str(line).unwrap();
            let mut expected_keys = vec![
                "agentType",
                "branch",
                "cacheReadTokens",
                "cacheWrite1hTokens",
                "cacheWrite5mTokens",
                "cacheWriteTokens",
                "inputTokens",
                "kind",
                "model",
                "outputRecorded",
                "outputSource",
                "outputTokens",
                "repository",
                "repositoryRule",
                "runtime",
                "sessionId",
                "thinkingTokens",
                "thread",
                "timestamp",
                "turnId",
                "workingDirectory",
            ];
            let start_type = match (row["runtime"].as_str(), row["turnId"].as_str()) {
                (Some("codex"), Some("resp_archived_1")) => Some("launcher"),
                (Some("codex"), Some("resp_1" | "resp_2" | "resp_3" | "req_A8_scratch")) => {
                    Some("terminal")
                }
                _ => None,
            };
            if let Some(start_type) = start_type {
                assert_eq!(row["startType"].as_str(), Some(start_type), "{line}");
                expected_keys.push("startType");
            }
            if row["runtime"].as_str() == Some("codex") {
                assert_eq!(
                    row["codexWorkItem"].as_str(),
                    Some("unattributed"),
                    "{line}"
                );
                expected_keys.push("codexWorkItem");
            }
            expected_keys.sort_unstable();
            assert_eq!(keys(&row), expected_keys, "{line}");
            rows += 1;
        }
        assert_eq!(rows, turns);
    }
}

#[test]
fn synthetic_line_does_not_replace_real_turn() {
    let tmp = TempDir::new("synthetic");
    let usage = read_session(
        &tmp.home(),
        &[
            turn_line(
                "req_1",
                "/nowhere/x",
                "claude-opus-5",
                json!(150),
                "2026-05-01T09:00:00.000Z",
            ),
            turn_line(
                "req_1",
                "/nowhere/x",
                "<synthetic>",
                json!(0),
                "2026-05-01T09:00:05.000Z",
            ),
        ],
        &[],
    );
    assert_eq!(usage.rows.len(), 1);
    let turn = &usage.rows[0];
    assert_eq!(
        (
            turn.model.as_str(),
            turn.output_tokens,
            turn.timestamp.as_str()
        ),
        ("claude-opus-5", 150, "2026-05-01T09:00:00.000Z")
    );
    assert_eq!(rejected(&usage), (0, 0));
}

#[test]
fn last_repeated_line_wins() {
    let tmp = TempDir::new("repeated");
    let line = |output_tokens: Value, timestamp: &str| {
        turn_line(
            "req_1",
            "/nowhere/x",
            "claude-opus-5",
            output_tokens,
            timestamp,
        )
    };
    let usage = read_session(
        &tmp.home(),
        &[
            line(json!(5), "2026-05-01T09:00:00.000Z"),
            line(json!(40), "2026-05-01T09:00:01.000Z"),
            line(json!(87), "2026-05-01T09:00:02.000Z"),
            // Not admitted, so it cannot be the last value.
            line(json!("90"), "2026-05-01T09:00:03.000Z"),
        ],
        &[],
    );
    assert_eq!(usage.rows.len(), 1);
    let turn = &usage.rows[0];
    assert_eq!(
        (turn.output_tokens, turn.timestamp.as_str()),
        (87, "2026-05-01T09:00:02.000Z")
    );
    assert_eq!(rejected(&usage), (1, 0));
}

// Each written row's turn id, `outputRecorded` and `outputSource`, read back from the file.
fn output_flags(usage: &UsageRead) -> Vec<(String, Value, Value)> {
    serialise_usage_file(None, &usage.rows)
        .lines()
        .skip(1)
        .map(|line| {
            let row: Value = serde_json::from_str(line).unwrap();
            (
                row["turnId"].as_str().unwrap().to_string(),
                row["outputRecorded"].clone(),
                row["outputSource"].clone(),
            )
        })
        .collect()
}

// The final admitted line decides: one without a stop_reason holds a placeholder output count.
#[test]
fn stop_null_turn_is_unrecorded() {
    let tmp = TempDir::new("stop-null");
    let line = |request_id: &str, timestamp: &str| {
        turn_line(
            request_id,
            "/nowhere/x",
            "claude-opus-5",
            json!(8),
            timestamp,
        )
    };
    let usage = read_session(
        &tmp.home(),
        &[
            with_stop_reason(
                line("req_null", "2026-05-01T09:00:00.000Z"),
                Some(Value::Null),
            ),
            with_stop_reason(line("req_missing", "2026-05-01T09:00:01.000Z"), None),
            line("req_set", "2026-05-01T09:00:02.000Z"),
            line("req_set_then_null", "2026-05-01T09:00:03.000Z"),
            with_stop_reason(
                line("req_set_then_null", "2026-05-01T09:00:04.000Z"),
                Some(Value::Null),
            ),
        ],
        &[],
    );
    let flag =
        |turn: &str, recorded: bool| (turn.to_string(), json!(recorded), json!("transcript"));
    assert_eq!(
        output_flags(&usage),
        [
            flag("req_null", false),
            flag("req_missing", false),
            flag("req_set", true),
            flag("req_set_then_null", false),
        ]
    );
    assert_eq!(rejected(&usage), (0, 0));
}

#[test]
fn stop_reason_of_any_type_counts_as_present() {
    let tmp = TempDir::new("stop-any-type");
    let usage = read_session(
        &tmp.home(),
        &[
            with_stop_reason(
                turn_line(
                    "req_number",
                    "/nowhere/x",
                    "claude-opus-5",
                    json!(8),
                    "2026-05-01T09:00:00.000Z",
                ),
                Some(json!(7)),
            ),
            with_stop_reason(
                turn_line(
                    "req_object",
                    "/nowhere/x",
                    "claude-opus-5",
                    json!(8),
                    "2026-05-01T09:00:01.000Z",
                ),
                Some(json!({"reason": "end_turn"})),
            ),
        ],
        &[],
    );
    let recorded = |turn: &str| (turn.to_string(), json!(true), json!("transcript"));
    assert_eq!(
        output_flags(&usage),
        [recorded("req_number"), recorded("req_object")]
    );
    assert_eq!(rejected(&usage), (0, 0));
}

// The view check runs as each line is read, as the integer check does, so an unreadable line
// is skipped before it can replace an earlier line for the same turn or set Codex's repeat
// guard.
#[test]
fn unreadable_streamed_line_keeps_the_earlier_one() {
    let tmp = TempDir::new("unreadable-streamed");
    let home = tmp.home();
    let line = |output_tokens: u64, timestamp: &str| {
        turn_line(
            "req_1",
            "/nowhere/x",
            "claude-opus-5",
            json!(output_tokens),
            timestamp,
        )
    };
    for last in [
        line(UNSAFE_COUNT, "2026-05-01T09:00:01.000Z"),
        line(9, "not-a-date"),
    ] {
        let usage = read_session(&home, &[line(5, "2026-05-01T09:00:00.000Z"), last], &[]);
        let turns: Vec<(&str, u64, &str)> = usage
            .rows
            .iter()
            .map(|row| {
                (
                    row.turn_id.as_str(),
                    row.output_tokens,
                    row.timestamp.as_str(),
                )
            })
            .collect();
        assert_eq!(turns, [("req_1", 5, "2026-05-01T09:00:00.000Z")]);
        assert_eq!(rejected(&usage), (1, 0));
    }
}
