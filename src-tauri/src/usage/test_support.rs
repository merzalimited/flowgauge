use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::telemetry::TelemetryListener;
use crate::test_support::TempDir;
use crate::usage::commands::{
    extent_measured, page_measured, regenerate_then_listen, summary_measured,
};
use crate::usage::database::{
    create_store, meta, save, write_usage_jsonl, StoreUpdate, STORE_FILE,
};
use crate::usage::discovery::{codex_rollout_paths, transcript_paths};
use crate::usage::merge::{merge_turns, read_transcripts, TurnCopies};
use crate::usage::regenerate::{regenerate, RegenerateTrigger, UsageStatus};
use crate::usage::store::write_atomically;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};

// The fixture's stand-in for the home folder. A git folder cannot be committed as a fixture, so
// the test builds the repositories under a real temporary home and puts its path in place of
// this placeholder in the transcripts and the expected file alike.
pub(super) const HOME_PLACEHOLDER: &str = "/__HOME__";
pub(super) const FIXTURE_DIR: &str =
    concat!(env!("CARGO_MANIFEST_DIR"), "/../fixtures/usage-transcripts");
pub(super) const SESSION: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

pub(super) fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

pub(super) fn path_text(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

// A working directory as the usage file writes it: with forward slashes, so a Windows path
// reads as it does on Linux, where this changes nothing.
pub(super) fn slashed(path: &str) -> String {
    path.replace('\\', "/")
}

// A path as it sits inside a JSON string, so a Windows path's backslashes are escaped.
pub(super) fn json_text(path: &str) -> String {
    let quoted = Value::from(path).to_string();
    quoted[1..quoted.len() - 1].to_string()
}

pub(super) fn git_origin(repository: &Path, url: &str) {
    write(
        &repository.join(".git/config"),
        &format!(
            "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"
        ),
    );
}

pub(super) fn copy_fixture(from: &Path, to: &Path, home: &str) {
    for entry in fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let target = to.join(path.file_name().unwrap());
        if path.is_dir() {
            copy_fixture(&path, &target, home);
        } else {
            let text = fs::read_to_string(&path).unwrap();
            write(&target, &text.replace(HOME_PLACEHOLDER, home));
        }
    }
}

// The fixture home: a clone, a linked worktree of it whose `.git` is a `gitdir:` file, a clone
// whose origin carries an access token, a folder holding no repository, and the fixture
// transcripts under `.claude` and rollouts under `.codex`, whose working directories carry the
// home as this system spells it.
pub(super) fn fixture_home() -> (TempDir, PathBuf) {
    let tmp = TempDir::new("fixture");
    let home = tmp.home();
    let home_text = path_text(&home);
    git_origin(&home.join("flowgauge"), "git@github.com:acme/flowgauge.git");
    write(
        &home.join("flowgauge/.git/worktrees/job-live/commondir"),
        "../..\n",
    );
    write(
        &home.join("flowgauge/.claude/worktrees/job-live/.git"),
        &format!("gitdir: {home_text}/flowgauge/.git/worktrees/job-live\n"),
    );
    git_origin(
        &home.join("tokenrepo"),
        "https://x-access-token:SENTINEL-SECRET@github.com/o/r.git",
    );
    fs::create_dir_all(home.join("scratch")).unwrap();
    copy_fixture(
        &Path::new(FIXTURE_DIR).join("claude-code"),
        &home.join(".claude"),
        &json_text(&home_text),
    );
    copy_fixture(
        &Path::new(FIXTURE_DIR).join("codex"),
        &home.join(".codex"),
        &json_text(&home_text),
    );
    (tmp, home)
}

// The rows read, plus each transcript's yield, in the order the transcripts were given.
pub(super) struct UsageRead {
    pub(super) rows: Vec<UsageRow>,
    pub(super) transcripts: Vec<TranscriptRead>,
}

// One run's read of the transcripts alone, with no store to fold in.
pub(super) fn read_usage(
    transcripts: &[(Source, PathBuf)],
    home: &Path,
    known_remotes: &[(String, String)],
) -> io::Result<UsageRead> {
    let mut turns = TurnCopies::default();
    let transcripts = read_transcripts(transcripts, &mut turns, home)?;
    Ok(UsageRead {
        rows: merge_turns(turns, home, known_remotes, &BTreeMap::new()),
        transcripts,
    })
}

pub(super) fn read_all(
    claude_root: &Path,
    home: &Path,
    known_remotes: &[(String, String)],
) -> UsageRead {
    let transcripts: Vec<(Source, PathBuf)> = transcript_paths(&claude_root.join("projects"))
        .unwrap()
        .into_iter()
        .map(|path| (Source::ClaudeCode, path))
        .collect();
    read_usage(&transcripts, home, known_remotes).expect("the transcripts read")
}

pub(super) fn read_codex(home: &Path, rollouts: &[PathBuf]) -> UsageRead {
    let rollouts: Vec<(Source, PathBuf)> = rollouts
        .iter()
        .map(|path| (Source::Codex, path.clone()))
        .collect();
    read_usage(&rollouts, home, &[]).expect("the rollouts read")
}

// The fixture rollouts read with no known remotes from a store.
pub(super) fn codex_fixture_run(home: &Path) -> UsageRead {
    read_codex(home, &codex_rollout_paths(&home.join(".codex")).unwrap())
}

pub(super) fn expected_file(home: &Path) -> String {
    expected_fixture("expected-claude-code.jsonl", home)
}

pub(super) fn expected_fixture(name: &str, home: &Path) -> String {
    fs::read_to_string(Path::new(FIXTURE_DIR).join(name))
        .unwrap()
        .replace(HOME_PLACEHOLDER, &slashed(&path_text(home)))
}

pub(super) fn rejected(usage: &UsageRead) -> (u64, u64) {
    usage
        .transcripts
        .iter()
        .fold((0, 0), |(skipped, unkeyed), r| {
            (skipped + r.skipped, unkeyed + r.unkeyed)
        })
}

// One assistant line in the transcript shape, with content, so a leak would show.
pub(super) fn turn_line(
    request_id: &str,
    cwd: &str,
    model: &str,
    output_tokens: Value,
    timestamp: &str,
) -> String {
    json!({
        "type": "assistant",
        "requestId": request_id,
        "sessionId": SESSION,
        "timestamp": timestamp,
        "cwd": cwd,
        "gitBranch": "main",
        "isSidechain": false,
        "message": {
            "model": model,
            "content": [{"type": "text", "text": "SENTINEL-CONTENT-REPLY"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": output_tokens},
        },
    })
    .to_string()
}

pub(super) fn read_session(
    home: &Path,
    lines: &[String],
    known_remotes: &[(String, String)],
) -> UsageRead {
    let claude_root = home.join(".claude");
    write(
        &claude_root.join(format!("projects/-p/{SESSION}.jsonl")),
        &(lines.join("\n") + "\n"),
    );
    read_all(&claude_root, home, known_remotes)
}

pub(super) fn row<'a>(usage: &'a UsageRead, turn_id: &str) -> &'a UsageRow {
    usage
        .rows
        .iter()
        .find(|row| row.turn_id == turn_id)
        .unwrap_or_else(|| panic!("no row for {turn_id}"))
}

// One rollout line; a `None` timestamp leaves the field out.
pub(super) fn rollout_json(timestamp: Option<&str>, kind: &str, payload: Value) -> String {
    let mut line = json!({"type": kind, "payload": payload});
    if let Some(timestamp) = timestamp {
        line["timestamp"] = json!(timestamp);
    }
    line.to_string()
}

pub(super) fn session_meta_json(session: &str) -> String {
    rollout_json(
        Some("2026-09-11T10:00:00.000Z"),
        "session_meta",
        json!({"id": session, "session_id": session, "source": "cli"}),
    )
}

pub(super) fn turn_context_json(turn_id: &str) -> String {
    rollout_json(
        Some("2026-09-11T10:00:01.000Z"),
        "turn_context",
        json!({"turn_id": turn_id, "model": "gpt-5.3-codex", "cwd": "/scratch"}),
    )
}

// A `token_count` whose running total and own usage are both `input` input tokens.
pub(super) fn token_count_json(timestamp: Option<&str>, input: u64) -> String {
    let usage = json!({
        "input_tokens": input,
        "cached_input_tokens": 0,
        "output_tokens": 0,
        "reasoning_output_tokens": 0,
    });
    rollout_json(
        timestamp,
        "event_msg",
        json!({
            "type": "token_count",
            "info": {"total_token_usage": usage, "last_token_usage": usage},
        }),
    )
}

pub(super) fn write_rollout(folder: &Path, session: &str, lines: &[String]) -> PathBuf {
    let path = folder.join(format!("rollout-2026-09-11T10-00-00-{session}.jsonl"));
    write(&path, &(lines.join("\n") + "\n"));
    path
}

// A turn line with its `stop_reason` set to `stop_reason`, or removed for `None`.
pub(super) fn with_stop_reason(line: String, stop_reason: Option<Value>) -> String {
    let mut line: Value = serde_json::from_str(&line).unwrap();
    let message = line["message"].as_object_mut().unwrap();
    match stop_reason {
        Some(value) => message.insert("stop_reason".to_string(), value),
        None => message.remove("stop_reason"),
    };
    line.to_string()
}

// 2^53, one past JavaScript's Number.MAX_SAFE_INTEGER.
pub(super) const UNSAFE_COUNT: u64 = 9_007_199_254_740_992;

// A row with every count at its largest safe value and every optional count reported.
pub(super) fn view_row(timestamp: &str) -> UsageRow {
    let most = 9_007_199_254_740_991_u64;
    serde_json::from_value(json!({
        "kind": "turn",
        "runtime": RUNTIME_CLAUDE_CODE,
        "turnId": "req_1",
        "sessionId": SESSION,
        "timestamp": timestamp,
        "model": "claude-opus-5",
        "inputTokens": most,
        "outputTokens": most,
        "cacheReadTokens": most,
        "cacheWrite5mTokens": most,
        "cacheWrite1hTokens": most,
        "cacheWriteTokens": most,
        "thinkingTokens": most,
        "thread": "main",
        "workingDirectory": "/nowhere/x",
        "repositoryRule": "unattributed",
    }))
    .expect("a usage row")
}
pub(super) const TOKEN_SESSION: &str =
    "projects/-__HOME__-tokenrepo/22222222-2222-4222-8222-222222222222.jsonl";

// A Codex folder that is not there, for a run that reads the Claude Code folder alone.
pub(super) fn no_codex(home: &Path) -> PathBuf {
    home.join("no-codex")
}

pub(super) fn regenerate_into(
    claude_root: &Path,
    home: &Path,
    data_dir: &Path,
    display_name: Option<&str>,
) -> UsageStatus {
    regenerate(
        claude_root,
        &no_codex(home),
        home,
        data_dir,
        display_name,
        &TelemetryListener::default(),
        write_atomically,
        save,
    )
    .expect("regenerate succeeds")
}

// The store as Export writes it, read without changing it.
pub(super) fn store_text(data_dir: &Path) -> String {
    let store =
        Connection::open_with_flags(data_dir.join(STORE_FILE), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let mut text = Vec::new();
    write_usage_jsonl(&store, &mut text).unwrap();
    String::from_utf8(text).unwrap()
}

// A ready store holding nothing, as a first regenerate that found no Turn leaves it; Recording is
// On.
pub(crate) fn ready_store(data_dir: &Path) {
    let mut store = create_store(data_dir).unwrap();
    save(
        &mut store,
        &StoreUpdate {
            display_name: None,
            rows: &[],
            allowance: &BTreeSet::new(),
            transcripts: &BTreeMap::new(),
            last_run: 0,
        },
    )
    .unwrap();
}

// Sets Recording to Paused the way the store records it.
pub(super) fn pause_recording(data_dir: &Path) {
    let changed = Connection::open(data_dir.join(STORE_FILE))
        .unwrap()
        .execute("UPDATE meta SET value='paused' WHERE key='recording'", [])
        .unwrap();
    assert_eq!(changed, 1, "the store holds the recording setting");
}

pub(super) fn copy_tree(from: &Path, to: &Path) {
    if from.is_dir() {
        for entry in fs::read_dir(from).unwrap() {
            let name = entry.unwrap().file_name();
            copy_tree(&from.join(&name), &to.join(&name));
        }
    } else {
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        fs::copy(from, to).unwrap();
    }
}

// A home holding an empty Claude Code projects folder, so a run with no other folder succeeds, a
// clone `repo` with its plain job worktree folder `job-6`, and the Antigravity fixture brains.
pub(super) fn antigravity_home() -> (TempDir, PathBuf) {
    let tmp = TempDir::new("antigravity");
    let home = tmp.home();
    fs::create_dir_all(home.join(".claude/projects")).unwrap();
    git_origin(&home.join("repo"), "https://github.com/acme/repo.git");
    fs::create_dir_all(home.join("repo/.claude/worktrees/job-6")).unwrap();
    copy_tree(
        &Path::new(FIXTURE_DIR).join("antigravity/brain"),
        &home.join(".gemini/antigravity-cli/brain"),
    );
    (tmp, home)
}

// The shapes of `conversation_summaries` a test writes: the real table, whose prose columns call a
// `marker()` function only the writer has, so any read naming them fails to prepare, and two that
// pass prose off under an allowed name.
pub(super) enum Summaries {
    Table,
    View,
    GeneratedParent,
}

// Writes Antigravity's conversation list with `(conversation_id, workspace_uris,
// parent_conversation_id)` rows, replacing any earlier file, in WAL mode as the live database is.
pub(super) fn write_summaries(home: &Path, rows: &[(&str, &str, &str)], shape: Summaries) {
    let path = home.join(".gemini/antigravity-cli/conversation_summaries.db");
    let _ = fs::remove_file(&path);
    let connection = rusqlite::Connection::open(&path).unwrap();
    let mode: String = connection
        .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    if let Summaries::Table = shape {
        connection
            .create_scalar_function(
                "marker",
                1,
                rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
                |_| Ok("MARKER-TITLE".to_string()),
            )
            .unwrap();
    }
    let (schema, insert) = match shape {
        Summaries::Table => (
            "CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, \
             parent_conversation_id TEXT, title TEXT GENERATED ALWAYS AS (marker(conversation_id)) \
             VIRTUAL, preview TEXT GENERATED ALWAYS AS (marker(conversation_id)) VIRTUAL)",
            "INSERT INTO conversation_summaries (conversation_id, workspace_uris, \
             parent_conversation_id) VALUES (?1, ?2, ?3)",
        ),
        Summaries::View => (
            "CREATE TABLE real (conversation_id TEXT, workspace_uris TEXT, \
             parent_conversation_id TEXT, title TEXT); CREATE VIEW conversation_summaries AS \
             SELECT conversation_id, workspace_uris, title AS parent_conversation_id FROM real",
            "INSERT INTO real (conversation_id, workspace_uris, parent_conversation_id, title) \
             VALUES (?1, ?2, ?3, 'MARKER-TITLE')",
        ),
        Summaries::GeneratedParent => (
            "CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, \
             title TEXT, parent_conversation_id TEXT GENERATED ALWAYS AS (title) VIRTUAL)",
            "INSERT INTO conversation_summaries (conversation_id, workspace_uris, title) \
             VALUES (?1, ?2, 'MARKER-TITLE')",
        ),
    };
    connection.execute_batch(schema).unwrap();
    for &(conversation, workspaces, parent) in rows {
        match shape {
            Summaries::GeneratedParent => connection.execute(insert, [conversation, workspaces]),
            _ => connection.execute(insert, [conversation, workspaces, parent]),
        }
        .unwrap();
    }
    drop(connection);
    // Bytes 18 and 19 of the header are 2 in WAL mode, the form the reader has to load.
    assert_eq!(&fs::read(&path).unwrap()[18..20], &[2, 2]);
}

// A folder as the usage file records it: forward slashes and a lowercase drive letter.
pub(super) fn ledger_folder(path: &Path) -> String {
    let folder = slashed(&path_text(path));
    match folder.as_bytes() {
        [drive, b':', ..] => format!("{}{}", drive.to_ascii_lowercase() as char, &folder[1..]),
        _ => folder,
    }
}

// What a status reports apart from when it ran.
pub(super) fn counts(status: &UsageStatus) -> (usize, u64, u64, usize) {
    (
        status.rows,
        status.skipped,
        status.unkeyed,
        status.unattributed,
    )
}

// One more Turn in a transcript of its own, so a read of the logs changes the store.
pub(super) fn add_transcript(home: &Path, transcript: &str, request_id: &str) {
    let line = turn_line(
        request_id,
        "/nowhere/after",
        "claude-opus-5",
        json!(5),
        "2026-09-12T10:00:00.000Z",
    );
    write(
        &home.join(format!(".claude/projects/-after/{transcript}.jsonl")),
        &(line + "\n"),
    );
}

// `usage_regenerate`'s body over the home's Claude Code folder at launch, with no listener started
// and `save` the store's write.
pub(super) fn regenerate_with_writer(
    locks: &UsageLocks,
    home: &Path,
    data_dir: &Path,
    save: impl FnOnce(&mut Connection, &StoreUpdate<'_>) -> Result<(), UsageFailure>,
) -> Result<UsageStatus, UsageFailure> {
    regenerate_then_listen(
        locks,
        &home.join(".claude"),
        &no_codex(home),
        home,
        data_dir,
        None,
        RegenerateTrigger::Launch,
        &TelemetryListener::default(),
        save,
        |_| {},
    )
}

// The revision the store beside `usage_file` records, or 0 when it records none.
pub(super) fn stored_revision(usage_file: &Path) -> u64 {
    let store = Connection::open_with_flags(
        usage_file.with_file_name(STORE_FILE),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    meta(&store, "revision")
        .unwrap()
        .map_or(0, |revision| revision.parse().unwrap())
}

// The extent, then the summary and the first page of sessions for `revision`, of 2026-09-12, the day
// `add_transcript` writes.
pub(super) fn reads(
    locks: &UsageLocks,
    data_dir: &Path,
    revision: u64,
) -> [Result<String, UsageFailure>; 3] {
    let day = json!({ "kind": "between", "from": "2026-09-12", "to": "2026-09-12" });
    let query = serde_json::from_value(json!({
        "zone": [{ "fromMs": 0, "offsetMs": 0 }],
        "range": day, "today": "2026-09-12", "runtime": null,
        "repository": { "kind": "all" }, "branch": { "kind": "all" },
        "comparisonCost": false, "baseline": null, "comparison": null,
        "costDay": "2026-09-12", "session": null, "sessionLimit": 20,
        "pullRequests": null, "workItems": null,
    }))
    .expect("the query deserialises");
    let sessions = serde_json::from_value(json!({ "kind": "daySessions" })).unwrap();
    let file = data_dir.join(store::USAGE_FILE);
    let last_read = Mutex::new(None);
    [
        extent_measured(locks, &file, None, &last_read),
        summary_measured(
            locks,
            &file,
            &query,
            revision,
            None,
            &last_read,
            &AtomicBool::new(false),
        ),
        page_measured(locks, &file, &query, &sessions, 0, revision),
    ]
}

// The Turns each of `reads` counts, the page's in its first session, or its failure as the page
// receives it.
pub(super) fn turns_read(reads: &[Result<String, UsageFailure>; 3]) -> [Value; 3] {
    const TURNS: [&str; 3] = ["/turns", "/figures/total/turns", "/items/0/tally/turns"];
    std::array::from_fn(|i| match &reads[i] {
        Ok(answer) => serde_json::from_str::<Value>(answer)
            .unwrap()
            .pointer(TURNS[i])
            .unwrap_or_else(|| panic!("no {} in {answer}", TURNS[i]))
            .clone(),
        Err(failure) => serde_json::to_value(failure).unwrap(),
    })
}
