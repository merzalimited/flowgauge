use super::*;
use crate::test_support::TempDir;
use crate::usage::test_support::{
    read_usage, session_meta_json, token_count_json, turn_context_json, turn_line, view_row, write,
    write_rollout, SESSION, UNSAFE_COUNT,
};
use crate::usage::Source;
use serde_json::json;

// A line the Usage view would refuse would make it refuse the whole file, so each reader's
// such lines are skipped in its own transcript's yield.
#[test]
fn rows_the_view_refuses_are_skipped() {
    let tmp = TempDir::new("view-refused");
    let home = tmp.home();
    let transcript = home.join(format!(".claude/projects/-p/{SESSION}.jsonl"));
    let claude_line = |request_id: &str, output_tokens: u64, timestamp: &str| {
        turn_line(
            request_id,
            "/nowhere/x",
            "claude-opus-5",
            json!(output_tokens),
            timestamp,
        )
    };
    write(
        &transcript,
        &[
            claude_line("req_good", 5, "2026-05-01T09:00:00.000Z"),
            claude_line("req_huge", UNSAFE_COUNT, "2026-05-01T09:00:01.000Z"),
            claude_line("req_undated", 5, "not-a-date"),
        ]
        .join("\n"),
    );
    let rollout = write_rollout(
        &tmp.0,
        "view-refused",
        &[
            session_meta_json("view-refused"),
            turn_context_json("t1"),
            token_count_json(Some("2026-09-11T10:00:02.000Z"), 100),
            turn_context_json("t2"),
            token_count_json(Some("2026-09-11T10:00:03.000Z"), UNSAFE_COUNT),
            turn_context_json("t3"),
            token_count_json(Some("not-a-date"), 200),
        ],
    );
    let usage = read_usage(
        &[(Source::ClaudeCode, transcript), (Source::Codex, rollout)],
        &home,
        &[],
    )
    .expect("the transcripts read");
    let turns: Vec<&str> = usage.rows.iter().map(|row| row.turn_id.as_str()).collect();
    assert_eq!(turns, ["req_good", "view-refused:t1:0"]);
    let skipped: Vec<u64> = usage.transcripts.iter().map(|read| read.skipped).collect();
    assert_eq!(skipped, [2, 2]);
}

// The oracle is the view's own refusal: V8's Date.parse reads every accepted timestamp below,
// and Number.isSafeInteger holds for 2^53 - 1 and not for 2^53.
#[test]
fn view_readable_accepts_only_what_the_view_reads() {
    for timestamp in [
        "2026-05-01T09:00:00Z",
        "2026-05-01T09:00:00.000Z",
        "2026-02-28T23:59:59.123456789+14:00",
        "2026-05-01T00:00:00-00:00",
        "2026-05-01T09:00:00.1+23:59",
        "2028-02-29T00:00:00Z",
        "2000-02-29T00:00:00Z",
    ] {
        assert!(view_readable(&view_row(timestamp)), "{timestamp}");
    }
    for timestamp in [
        "not-a-date",
        "2026-13-01T09:00:00Z",
        "2026-00-01T09:00:00Z",
        "2026-05-32T09:00:00Z",
        "2026-02-31T23:59:59.123456789+14:00",
        "2026-02-29T00:00:00Z",
        "1900-02-29T00:00:00Z",
        "2026-04-31T00:00:00Z",
        "2026-05-01T24:00:00Z",
        "2026-05-01T09:60:00Z",
        "2026-05-01T09:00:60Z",
        "2026-05-01T09:00Z",
        "2026-05-01 09:00:00Z",
        "2026-05-01t09:00:00z",
        "2026-05-01T09:00:00",
        "2026-05-01T09:00:00.Z",
        "2026-05-01T09:00:00+24:00",
        "2026-05-01T09:00:00+14:60",
        "2026-05-01T09:00:00+1400",
        "",
    ] {
        assert!(!view_readable(&view_row(timestamp)), "{timestamp}");
    }
    let unsafe_counts: [fn(&mut UsageRow); 7] = [
        |row| row.input_tokens = UNSAFE_COUNT,
        |row| row.output_tokens = UNSAFE_COUNT,
        |row| row.cache_read_tokens = Some(UNSAFE_COUNT),
        |row| row.cache_write_5m_tokens = Some(UNSAFE_COUNT),
        |row| row.cache_write_1h_tokens = Some(UNSAFE_COUNT),
        |row| row.cache_write_tokens = Some(UNSAFE_COUNT),
        |row| row.thinking_tokens = Some(UNSAFE_COUNT),
    ];
    for (field, set) in unsafe_counts.into_iter().enumerate() {
        let mut row = view_row("2026-05-01T09:00:00Z");
        set(&mut row);
        assert!(!view_readable(&row), "count field {field}");
    }
}
