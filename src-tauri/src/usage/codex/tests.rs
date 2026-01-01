use std::path::PathBuf;

use crate::test_support::TempDir;
use crate::usage::repositories::RepositoryRule;
use crate::usage::store::serialise_usage_file;
use crate::usage::test_support::{
    codex_fixture_run, expected_fixture, fixture_home, path_text, read_codex, rejected,
    rollout_json, row, session_meta_json, token_count_json, turn_context_json, write_rollout,
};
use serde_json::json;

// Every figure below is worked by hand from the fixture rollouts' numbers. inputTokens is
// input_tokens - cached_input_tokens, cacheReadTokens is cached_input_tokens, outputTokens is
// output_tokens as written, thinkingTokens is reasoning_output_tokens, and every cache write
// is null. The rows, in the file's timestamp order:
//   E (archived, `exec`, /scratch holds no repository, no git): resp_archived_1 at 09:00:05.100
//     from its record 700/200/25/5 -> in 500, read 200, out 25, thinking 5; branch null,
//     unattributed. Its token_count is not a row: the turn has a record.
//   A (`cli`, /flowgauge, branch main, resolved by origin to github.com/acme/flowgauge):
//     t1: two token_count lines, the second repeating the first total, then record resp_1
//       1200/1000/80/30 -> in 200, read 1000, out 80, thinking 30.
//     t2: records resp_2 2000/1500/50/0 -> in 500, read 1500, out 50, thinking 0, and resp_3
//       2600/2400/300/120 -> in 200, read 2400, out 300, thinking 120.
//     t6 (model gpt-5.5): record req_A8_scratch 900/0/40/10 -> in 900, read 0, out 40,
//       thinking 10. It shares its id with a Claude Code turn and is still its own row.
//   D (guardian of A, `source: {"subagent": {"other": "guardian"}}`, sessionId A's):
//     t7 record resp_guard_1 3000/2800/60/45 -> in 200, read 2800, out 60, thinking 45;
//     thread subagent, agentType guardian.
//   B (0.148, no session_id so sessionId is its id, /tokenrepo -> github.com/o/r, trunk):
//     t3:0 = count A, last 1000/600/100/40 -> in 400, read 600, out 100, thinking 40;
//     count A again is a repeat; t3:1 = count B, last 1400/1000/200/90 -> in 400,
//     read 1000, out 200, thinking 90. t4 opens with count B's total again, a repeat;
//     t4:0 = count C, last 800/700/30/0 -> in 100, read 700, out 30, thinking 0.
//   C (fork of B, sessionId B's): its replayed t3:0 and t3:1 lose to B's earlier copies;
//     t5:0 = its own count, last 3200/3000/150/70 -> in 200, read 3000, out 150, thinking 70.
//   B's and C's rows are keyed `<B's id>:<turn>:<n>`, written `<turn>:<n>` above.
// Skipped: A's cut line and A's record with a fractional count (2). Unkeyed: A's record for
// a turn with no context in the file, and B's count before any context (2). A's null-info
// token_count and every response item, message and compaction are neither.
#[test]
fn codex_parser_matches_expected_file() {
    let (_tmp, home) = fixture_home();
    let usage = codex_fixture_run(&home);
    assert_eq!(
        serialise_usage_file(None, &usage.rows),
        expected_fixture("expected-codex.jsonl", &home)
    );
    assert_eq!(rejected(&usage), (2, 2));
}

// A pre-0.150 fork replays its parent's turns with the parent's counts; each response is
// counted once whichever file is read first, and the fork's own turn counts its own usage.
#[test]
fn codex_fork_replay_counts_only_its_own_usage() {
    let (_tmp, home) = fixture_home();
    let sessions = home.join(".codex/sessions/2026/09/10");
    let parent =
        sessions.join("rollout-2026-09-10T11-00-00-019a3c00-0b0b-7b0b-8b0b-00000000000b.jsonl");
    let fork =
        sessions.join("rollout-2026-09-10T12-00-00-019a3c00-0c0c-7c0c-8c0c-00000000000c.jsonl");
    let parent_first = read_codex(&home, &[parent.clone(), fork.clone()]);
    let fork_first = read_codex(&home, &[fork, parent]);
    assert_eq!(
        serialise_usage_file(None, &parent_first.rows),
        serialise_usage_file(None, &fork_first.rows)
    );
    let turns: Vec<(&str, &str)> = fork_first
        .rows
        .iter()
        .map(|row| (row.turn_id.as_str(), row.timestamp.as_str()))
        .collect();
    // The t3 copies are the parent's, at its own times rather than the fork's 12:00.
    assert_eq!(
        turns,
        [
            (
                "019a3c00-0b0b-7b0b-8b0b-00000000000b:t3:0",
                "2026-09-10T11:00:10.000Z"
            ),
            (
                "019a3c00-0b0b-7b0b-8b0b-00000000000b:t3:1",
                "2026-09-10T11:00:20.000Z"
            ),
            (
                "019a3c00-0b0b-7b0b-8b0b-00000000000b:t4:0",
                "2026-09-10T11:01:10.000Z"
            ),
            (
                "019a3c00-0b0b-7b0b-8b0b-00000000000b:t5:0",
                "2026-09-10T12:01:30.000Z"
            ),
        ]
    );
    // t5's last_token_usage is 3200 input of which 3000 cached, 150 output of which 70
    // reasoning; its running total, 6100/4600/470/200, continues the parent's 2900/1600/320/130.
    let t5 = row(&fork_first, "019a3c00-0b0b-7b0b-8b0b-00000000000b:t5:0");
    assert_eq!(
        (
            t5.input_tokens,
            t5.cache_read_tokens,
            t5.output_tokens,
            t5.thinking_tokens,
            t5.cache_write_tokens,
        ),
        (200, Some(3000), 150, Some(70), None)
    );
    assert_eq!(t5.session_id, "019a3c00-0b0b-7b0b-8b0b-00000000000b");
}

// Codex writes non-unique turn ids such as `auto-compact-0`; two sessions reusing one each
// keep their pre-0.150 count.
#[test]
fn codex_legacy_turns_from_two_sessions_both_count() {
    let tmp = TempDir::new("codex-legacy-sessions");
    let home = tmp.home();
    let rollouts: Vec<PathBuf> = ["session-a", "session-b"]
        .into_iter()
        .map(|session| {
            write_rollout(
                &tmp.0,
                session,
                &[
                    session_meta_json(session),
                    turn_context_json("auto-compact-0"),
                    token_count_json(Some("2026-09-11T10:00:02.000Z"), 100),
                ],
            )
        })
        .collect();
    let usage = read_codex(&home, &rollouts);
    let turns: Vec<(&str, &str)> = usage
        .rows
        .iter()
        .map(|row| (row.turn_id.as_str(), row.session_id.as_str()))
        .collect();
    assert_eq!(
        turns,
        [
            ("session-a:auto-compact-0:0", "session-a"),
            ("session-b:auto-compact-0:0", "session-b"),
        ]
    );
    assert_eq!(rejected(&usage), (0, 0));
}

// A Codex turn run in a Windows folder is written with forward slashes.
#[test]
fn codex_backslashed_cwd_is_written_with_forward_slashes() {
    let tmp = TempDir::new("codex-backslashed-cwd");
    let home = tmp.home();
    let rollout = write_rollout(
        &tmp.0,
        "session-windows",
        &[
            session_meta_json("session-windows"),
            rollout_json(
                Some("2026-09-11T10:00:01.000Z"),
                "turn_context",
                json!({"turn_id": "turn-1", "model": "gpt-5.3-codex", "cwd": "C:\\Users\\dev\\flowgauge"}),
            ),
            token_count_json(Some("2026-09-11T10:00:02.000Z"), 100),
        ],
    );
    let usage = read_codex(&home, &[rollout]);
    let directories: Vec<&str> = usage
        .rows
        .iter()
        .map(|row| row.working_directory.as_str())
        .collect();
    assert_eq!(directories, ["C:/Users/dev/flowgauge"]);
}

// A count rejected for no timestamp, or for coming before `session_meta`, is not the previous
// count, so a valid count repeating its total is still a row.
#[test]
fn codex_rejected_count_does_not_hide_the_next() {
    let tmp = TempDir::new("codex-rejected-count");
    let home = tmp.home();
    let valid = token_count_json(Some("2026-09-11T10:00:02.000Z"), 100);
    for (session, lines) in [
        (
            "no-timestamp",
            vec![
                session_meta_json("no-timestamp"),
                turn_context_json("t1"),
                token_count_json(None, 100),
                valid.clone(),
            ],
        ),
        (
            "before-meta",
            vec![
                token_count_json(Some("2026-09-11T09:59:59.000Z"), 100),
                session_meta_json("before-meta"),
                turn_context_json("t1"),
                valid.clone(),
            ],
        ),
    ] {
        let usage = read_codex(&home, &[write_rollout(&tmp.0, session, &lines)]);
        let turns: Vec<&str> = usage.rows.iter().map(|row| row.turn_id.as_str()).collect();
        assert_eq!(turns, [format!("{session}:t1:0")], "{session}");
        assert_eq!(rejected(&usage), (1, 0), "{session}");
    }
}

#[test]
fn codex_unreadable_count_does_not_hide_the_next() {
    let tmp = TempDir::new("unreadable-count");
    let home = tmp.home();
    let rollout = write_rollout(
        &tmp.0,
        "unreadable-count",
        &[
            session_meta_json("unreadable-count"),
            turn_context_json("t1"),
            token_count_json(Some("not-a-date"), 100),
            token_count_json(Some("2026-09-11T10:00:02.000Z"), 100),
        ],
    );
    let usage = read_codex(&home, &[rollout]);
    let turns: Vec<(&str, &str)> = usage
        .rows
        .iter()
        .map(|row| (row.turn_id.as_str(), row.timestamp.as_str()))
        .collect();
    assert_eq!(
        turns,
        [("unreadable-count:t1:0", "2026-09-11T10:00:02.000Z")]
    );
    assert_eq!(rejected(&usage), (1, 0));
}

// A Turn run in a Codex worktree that is gone takes the remote its rollout recorded for that
// checkout; a Turn run in another folder takes none from it.
#[test]
fn codex_deleted_worktree_keeps_its_recorded_repository() {
    let tmp = TempDir::new("codex-deleted-worktree");
    let home = tmp.home();
    let worktree = path_text(&home.join(".codex/worktrees/0002/sample-tool"));
    let elsewhere = path_text(&home.join("elsewhere"));
    let rollouts: Vec<PathBuf> = [("session-v", &worktree), ("session-u", &elsewhere)]
        .into_iter()
        .map(|(session, turn_cwd)| {
            write_rollout(
                &tmp.0,
                session,
                &[
                    rollout_json(
                        Some("2026-09-11T10:00:00.000Z"),
                        "session_meta",
                        json!({
                            "id": session, "session_id": session, "source": "cli",
                            "thread_source": "user", "cwd": worktree,
                            "git": {"repository_url": "https://github.com/example-org/sample-tool.git"},
                        }),
                    ),
                    rollout_json(
                        Some("2026-09-11T10:00:01.000Z"),
                        "turn_context",
                        json!({"turn_id": "t1", "model": "gpt-5.3-codex", "cwd": turn_cwd}),
                    ),
                    token_count_json(Some("2026-09-11T10:00:02.000Z"), 100),
                ],
            )
        })
        .collect();
    let usage = read_codex(&home, &rollouts);
    let resolution = |session: &str| {
        let row = row(&usage, &format!("{session}:t1:0"));
        (row.repository.as_deref(), row.repository_rule)
    };
    assert_eq!(
        resolution("session-v"),
        (
            Some("github.com/example-org/sample-tool"),
            RepositoryRule::Remote
        )
    );
    assert_eq!(
        resolution("session-u"),
        (None, RepositoryRule::Unattributed)
    );
}
