use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::test_support::TempDir;
use crate::usage::database::{open_store, STORE_FILE};
use crate::usage::test_support::{
    add_transcript, expected_file, fixture_home, no_codex, pause_recording, reads, regenerate_into,
    regenerate_with_writer, store_text, stored_revision, turns_read, write,
};
use serde_json::{json, Value};
use tauri_plugin_dialog::FilePath;

mod scale;

// The panel polls this while a regenerate may be running; it answers at once from the listener.
// Mutation: take `usage.locks.writer` in `telemetry_status`.
#[test]
fn telemetry_status_does_not_take_the_single_flight_lock() {
    let usage = Arc::new(UsageState::default());
    let _running = usage.locks.writer.lock().unwrap();
    let (answer, answered) = std::sync::mpsc::channel();
    let polled = Arc::clone(&usage);
    std::thread::spawn(move || {
        let _ = answer.send(serde_json::to_value(telemetry_status(&polled)).unwrap());
    });
    let status = answered
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("the status answers while the single-flight lock is held");
    assert_eq!(
        status,
        json!({
            "listening": false,
            "port": 14318,
            "received": 0,
            "rejected": 0,
            "dropped": 0,
            "lastReceived": null,
            "recovered": 0,
            "unmatched": 0,
            "reason": "usage-file-off"
        })
    );
}

// A read while a regenerate or delete runs would report a store that is being replaced or removed.
// Mutation: bypass `single_flight`.
#[test]
fn recording_answers_busy_while_the_lock_is_held() {
    let dir = TempDir::new("usage-recording-busy");
    let usage = UsageState::default();
    let running = usage.locks.writer.lock().unwrap();
    assert_eq!(
        serde_json::to_value(read_recording(&usage.locks.writer, &dir.0).unwrap_err()).unwrap(),
        json!({ "kind": "busy" })
    );
    drop(running);
    assert_eq!(
        serde_json::to_value(read_recording(&usage.locks.writer, &dir.0).unwrap()).unwrap(),
        json!({ "recording": "not-started" })
    );
}

#[test]
fn regenerate_while_one_runs_is_busy() {
    let lock = Mutex::new(());
    let running = lock.lock().unwrap();
    assert_eq!(
        serde_json::to_value(
            single_flight(&lock, || -> Result<(), UsageFailure> {
                panic!("must not run")
            })
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "busy" })
    );
    drop(running);
    assert_eq!(single_flight(&lock, || Ok(7)), Ok(7));
}

#[test]
fn usage_open_line_prints_every_stage_in_the_fixed_format() {
    let native = NativeRead {
        open: 1,
        read_ms: 412,
        encode_ms: 90,
        extent_bytes: 277333741,
        wire_bytes: Some(60000000),
    };
    let report = UsageOpenReport {
        open: 1,
        outcome: UsageOpenOutcome::Complete,
        round_trip_ms: Some(1212),
        parse_ms: Some(1200),
        add_up_ms: Some(300),
        paint_script_ms: Some(500),
        paint_frame_ms: Some(16),
        busy_wait_ms: 0,
        busy_polls: 0,
        rows: Some(436145),
    };
    assert_eq!(
        usage_open_line(&report, Some(native)),
        "usage open: outcome=complete native_read_ms=412 encode_ms=90 transfer_ms=710 \
             parse_ms=1200 add_up_ms=300 paint_script_ms=500 paint_frame_ms=16 busy_wait_ms=0 \
             busy_polls=0 extent_bytes=277333741 wire_bytes=60000000 over_budget=true rows=436145"
    );
    let unreached = UsageOpenReport {
        open: 1,
        outcome: UsageOpenOutcome::Failed,
        round_trip_ms: None,
        parse_ms: None,
        add_up_ms: None,
        paint_script_ms: None,
        paint_frame_ms: None,
        busy_wait_ms: 2000,
        busy_polls: 1,
        rows: None,
    };
    assert_eq!(
        usage_open_line(&unreached, Some(native)),
        "usage open: outcome=failed native_read_ms=412 encode_ms=90 transfer_ms=unavailable \
             parse_ms=unavailable add_up_ms=unavailable paint_script_ms=unavailable \
             paint_frame_ms=unavailable busy_wait_ms=2000 busy_polls=1 \
             extent_bytes=277333741 wire_bytes=60000000 over_budget=true rows=unavailable"
    );
}

// A read that ends busy has measured nothing, so the slot must not keep an earlier read for the
// next open report to print as its own.
#[test]
fn a_busy_read_leaves_no_native_read_behind() {
    let tmp = TempDir::new("read-measured-busy");
    let store = tmp.0.join("data").join(USAGE_FILE);
    let last_read = Mutex::new(Some(NativeRead {
        open: 1,
        read_ms: 412,
        encode_ms: 90,
        extent_bytes: 277333741,
        wire_bytes: Some(60000000),
    }));
    let locks = UsageLocks::default();
    let running = locks.writer.lock().unwrap();
    let excluded = locks.access.write().unwrap();
    assert_eq!(
        serde_json::to_value(extent_measured(&locks, &store, Some(1), &last_read).unwrap_err())
            .unwrap(),
        json!({ "kind": "busy" })
    );
    drop((running, excluded));
    assert!(lock_field(&last_read).is_none());
}

// Opening View before any history exists answers no-usage-file and leaves the data folder as it
// was. Mutation: `open_store` creates the store whether or not history exists.
#[test]
fn view_without_history_creates_no_store() {
    let tmp = TempDir::new("view-no-history");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let last_read = Mutex::new(None);
    assert_eq!(
        serde_json::to_value(
            extent_measured(
                &UsageLocks::default(),
                &data.join(USAGE_FILE),
                Some(1),
                &last_read
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "no-usage-file" })
    );
    assert_eq!(fs::read_dir(&data).unwrap().count(), 0);
}

// No native read is not a read of 0 ms and 0 bytes: every figure that depends on it is unavailable.
#[test]
fn a_missing_native_read_prints_unavailable_never_zero() {
    let report = UsageOpenReport {
        open: 1,
        outcome: UsageOpenOutcome::Complete,
        round_trip_ms: Some(1212),
        parse_ms: Some(1200),
        add_up_ms: Some(300),
        paint_script_ms: Some(500),
        paint_frame_ms: Some(16),
        busy_wait_ms: 0,
        busy_polls: 0,
        rows: Some(436145),
    };
    assert_eq!(
        usage_open_line(&report, None),
        "usage open: outcome=complete native_read_ms=unavailable encode_ms=unavailable \
             transfer_ms=unavailable parse_ms=1200 add_up_ms=300 paint_script_ms=500 \
             paint_frame_ms=16 busy_wait_ms=0 busy_polls=0 extent_bytes=unavailable \
             wire_bytes=unavailable over_budget=unavailable rows=436145"
    );
}

#[test]
fn usage_open_report_refuses_any_field_outside_its_list() {
    let mut report = json!({
        "open": 1,
        "outcome": "complete",
        "roundTripMs": 1212,
        "parseMs": 1200,
        "addUpMs": 300,
        "paintScriptMs": 500,
        "paintFrameMs": 16,
        "busyWaitMs": 0,
        "busyPolls": 0,
        "rows": 436145
    });
    assert!(serde_json::from_value::<UsageOpenReport>(report.clone()).is_ok());
    report["repository"] = json!("octocat/usage-demo");
    assert!(serde_json::from_value::<UsageOpenReport>(report).is_err());
}

// A usage file whose Codex decision is invalid is refused by every path that would migrate it:
// the file stays as it was and no store becomes ready.
#[test]
fn corrupt_codex_work_item_leaves_the_store_untouched() {
    use crate::usage::database::STORE_FILE;
    use crate::usage::regenerate::regenerate;
    use serde_json::Value;

    let tmp = TempDir::new("codex-work-item-read");
    let home = tmp.home();
    let claude = home.join(".claude");
    let codex = home.join(".codex");
    fs::create_dir_all(codex.join("sessions")).unwrap();
    let data = tmp.0.join("data");
    let store = data.join(USAGE_FILE);
    let exported = tmp.0.join("export.jsonl");
    let locks = UsageLocks::default();
    let last_read = Mutex::new(None);
    let regenerate = |data: &Path| {
        regenerate(
            &claude,
            &codex,
            &home,
            data,
            None,
            &TelemetryListener::default(),
            write_atomically,
            save,
        )
    };
    let row = |id: &str, runtime: &str, decision: Option<Value>| {
        let mut row = json!({
            "kind": "turn", "runtime": runtime, "turnId": id, "sessionId": "session",
            "timestamp": "2026-09-11T10:00:00.000Z", "model": "gpt-5.4-mini",
            "inputTokens": 70, "outputTokens": 7, "cacheReadTokens": 30, "thinkingTokens": 2,
            "outputRecorded": true, "outputSource": "transcript", "thread": "main",
            "workingDirectory": "/work/opaque", "branch": "main", "repositoryRule": "unattributed",
        });
        if let Some(decision) = decision {
            row["codexWorkItem"] = decision;
        }
        row
    };
    let header = "{\"kind\":\"header\",\"schema\":1,\"displayName\":null}\n";
    let accepted = [
        ("legacy", None),
        ("issue", Some("github.com/acme/repo#42")),
        ("jira", Some("jira:TINY-1")),
        ("unnamed", Some("unattributed")),
    ];
    let valid =
        accepted.map(|(id, decision)| row(id, "codex", decision.map(|decision| json!(decision))));
    let valid_text = format!("{header}{}\n", valid.map(|row| row.to_string()).join("\n"));
    write(&store, &valid_text);
    let extent: Value =
        serde_json::from_str(&extent_measured(&locks, &store, Some(1), &last_read).unwrap())
            .unwrap();
    assert_eq!(extent["turns"], json!(accepted.len()));
    assert_eq!(regenerate(&data).unwrap().rows, accepted.len());

    let cases = std::cell::Cell::new(0);
    let assert_corrupt = |case: &str, text: &str| {
        extent_measured(&locks, &store, Some(1), &last_read)
            .expect("the prior valid read succeeds");
        assert!(lock_field(&last_read).is_some());
        cases.set(cases.get() + 1);
        let legacy = tmp.0.join(format!("legacy-{}", cases.get()));
        let legacy_file = legacy.join(USAGE_FILE);
        write(&legacy_file, text);
        let untouched = |when: &str| {
            assert_eq!(
                fs::read(&legacy_file).unwrap(),
                text.as_bytes(),
                "{case} modified the usage file on {when}"
            );
            let ready = legacy.join(STORE_FILE).exists()
                && rusqlite::Connection::open(legacy.join(STORE_FILE))
                    .unwrap()
                    .query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
                        row.get::<_, i64>(0)
                    })
                    .unwrap()
                    > 0;
            assert!(!ready, "{case} left a store on {when}");
        };
        assert_eq!(
            extent_measured(&locks, &legacy_file, Some(1), &last_read).map(|_| ()),
            Err(UsageFailure::UsageFileCorrupt),
            "native read admitted {case}",
        );
        assert!(
            lock_field(&last_read).is_none(),
            "{case} left a success measurement"
        );
        untouched("read");
        assert_eq!(
            regenerate(&legacy).unwrap_err(),
            UsageFailure::UsageFileCorrupt,
            "regeneration admitted {case}"
        );
        untouched("regeneration");
        assert_eq!(
            export(&locks, &legacy_file, || Some(exported.clone())),
            Err(UsageFailure::UsageFileCorrupt),
            "export admitted {case}"
        );
        assert!(!exported.exists(), "{case} export wrote a file");
        untouched("export");
    };
    for value in [
        Value::Null,
        json!(42),
        json!(["unattributed"]),
        json!({"decision": "unattributed"}),
        json!("branch"),
        json!("github.com/Acme/repo#42"),
        json!("github.com/acme/repo#042"),
        json!("github.com/acme/repo#1234567890"),
        json!("jira:tiny-1"),
        json!("https://user:SYNTHETIC-CREDENTIAL@github.com/acme/repo#42"),
        json!("github.com/acme/group/repo#42"),
    ] {
        let decision = row("invalid", "codex", Some(value.clone()));
        assert_corrupt(
            &format!("Codex decision {value}"),
            &format!("{header}{decision}\n"),
        );
    }
    for decision in accepted.into_iter().filter_map(|(_, decision)| decision) {
        let invalid = row("foreign-runtime", "claude-code", Some(json!(decision)));
        assert_corrupt(
            &format!("Claude Code decision {decision}"),
            &format!("{header}{invalid}\n"),
        );
    }
    let unrelated = row("valid-prefix", "codex", None);
    let invalid = row("invalid-suffix", "codex", Some(json!("branch")));
    assert_corrupt(
        "bad decision after a row with a leading space",
        &format!("{header} {unrelated}\n{invalid}\n"),
    );
    let missing_opening_brace = row(
        "missing-opening-brace",
        "codex",
        Some(json!(
            "https://user:SYNTHETIC-CREDENTIAL@github.com/acme/repo#42"
        )),
    )
    .to_string();
    assert_corrupt(
        "Turn missing its opening brace and containing a synthetic credential",
        &format!(
            "{header}{}\n",
            missing_opening_brace.strip_prefix('{').unwrap()
        ),
    );
    let truncated = row("truncated", "codex", None).to_string();
    let truncated = truncated.strip_suffix('}').unwrap();
    assert_corrupt(
        "truncated Turn containing a synthetic credential",
        &format!(
            r#"{header}{truncated},"codexWorkItem":"https://user:SYNTHETIC-CREDENTIAL@github.com/acme/repo#42""#,
        ),
    );

    assert_eq!(regenerate(&data).unwrap().rows, accepted.len());
    let regenerated = store_text(&data);
    let rows: Vec<Value> = regenerated
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    for (id, decision) in accepted {
        let row = rows.iter().find(|row| row["turnId"] == id).unwrap();
        assert_eq!(
            row.get("codexWorkItem"),
            decision.map(|decision| json!(decision)).as_ref(),
            "{id}"
        );
    }
}

// A store saved on disk from the lines of a usage file. Answers the usage file's path.
fn saved_store(name: &str, lines: &[String]) -> (TempDir, std::path::PathBuf) {
    use crate::usage::database::{create_store, StoreUpdate};
    use crate::usage::store::parse_store;
    use crate::usage::UsageRow;
    use std::collections::BTreeMap;

    let parsed = parse_store(lines.join("\n").as_bytes()).expect("the lines are a usage file");
    let rows: Vec<UsageRow> = parsed.turns.into_values().collect();
    let tmp = TempDir::new(name);
    let mut conn = create_store(&tmp.home()).expect("the store is created");
    save(
        &mut conn,
        &StoreUpdate {
            display_name: None,
            rows: &rows,
            allowance: &parsed.allowance_readings,
            transcripts: &BTreeMap::new(),
            last_run: 0,
        },
    )
    .expect("the store is saved");
    let file = tmp.home().join(USAGE_FILE);
    (tmp, file)
}

// A store saved on disk with `turns` Turns spread over 90 days from 2026-08-01, `sessions` sessions,
// 12 repositories, 40 branches, 3 runtimes and 90 Codex allowance readings, all by arithmetic on the
// Turn's index so the store is the same on every run. Answers the usage file's path.
fn synthesised_store(turns: usize, sessions: usize) -> (TempDir, std::path::PathBuf) {
    let date = |day: usize| match day {
        0..=30 => format!("2026-08-{:02}", day + 1),
        31..=60 => format!("2026-09-{:02}", day - 30),
        _ => format!("2026-10-{:02}", day - 60),
    };
    let runtimes = [
        ("claude-code", "claude-opus-5"),
        ("codex", "gpt-5.5"),
        ("antigravity", "gemini-4-neon-high"),
    ];
    let mut lines = vec![r#"{"kind":"header","schema":2,"displayName":null}"#.to_string()];
    for i in 0..turns {
        let (runtime, model) = runtimes[i % 3];
        let session = i % sessions;
        lines.push(
            json!({
                "kind": "turn", "runtime": runtime, "turnId": format!("turn-{i}"),
                "sessionId": format!("{session:08}-0000-4000-8000-{session:012}"),
                "timestamp": format!("{}T{:02}:{:02}:00.000Z", date(i * 90 / turns), i % 24, (i / 24) % 60),
                "model": model, "inputTokens": 1000 + i, "outputTokens": 200 + i % 7,
                "outputRecorded": true, "outputSource": "transcript", "cacheReadTokens": 5000,
                "cacheWrite5mTokens": null, "cacheWrite1hTokens": null, "cacheWriteTokens": null,
                "thinkingTokens": null, "thread": "main", "agentType": null,
                "workingDirectory": format!("/work/repository-{}", i % 12),
                "branch": format!("feature/branch-{}", i % 40),
                "repository": format!("github.com/acme/repository-{}", i % 12),
                "repositoryRule": "remote",
            })
            .to_string(),
        );
    }
    for day in 0..90 {
        lines.push(
            json!({
                "kind": "weeklyAllowance", "runtime": "codex",
                "timestamp": format!("{}T12:00:00Z", date(day)),
                "usedPercent": day % 100, "resetsAtSeconds": null,
            })
            .to_string(),
        );
    }
    saved_store("synthesised-store", &lines)
}

// How many of each long list the long-lists store holds.
const LONG_LISTS: usize = 250;
// Every Turn of the long-lists store reads these cache read and output counts.
const LONG_LISTS_CACHE_READ: usize = 100;
const LONG_LISTS_OUTPUT: usize = 10;

// Index `i`'s branch: `feature/b-{249 - i}`, so they arrive in the reverse of their display order,
// and a hostile name last, which sorts first.
fn long_lists_branch(i: usize) -> String {
    if i == LONG_LISTS - 1 {
        "feature/<b>x</b>".to_string()
    } else {
        format!("feature/b-{:03}", LONG_LISTS - 1 - i)
    }
}

// Session `n`'s id: `n` below 250 is a one-Turn session, 250 the long session and 251 the
// default-branch Turn's.
fn long_lists_session(n: usize) -> String {
    format!("{n:08}-0000-4000-8000-{n:012}")
}

// The long session's Turn `j` input count; its Turn 180 is its largest.
fn long_lists_input(j: usize) -> usize {
    if j == 180 {
        9_000
    } else {
        1_000 + j
    }
}

// A store saved on disk whose lists outgrow a page, all by arithmetic on an index `i` below 250. On
// 2026-10-01, index `i` has a Codex Turn in session `i`, and Turn `i` of one long Claude Code
// session, both on `long_lists_branch(i)` and in working directory `i` of `github.com/acme/zeta`
// (150 of them, `i` below 150) or `github.com/acme/alpha` (100). One Claude Code Turn on the default
// branch `main` follows on 2026-10-02. Answers the usage file's path.
fn long_lists_store() -> (TempDir, std::path::PathBuf) {
    let turn = |runtime: &str,
                id: &str,
                session: usize,
                timestamp: String,
                input: usize,
                i: usize,
                branch: String| {
        let (repository, directory) = match i {
            0..150 => ("zeta", i),
            _ => ("alpha", i - 150),
        };
        let (model, cache_write) = match runtime {
            "codex" => ("gpt-5.5", json!(null)),
            _ => ("claude-opus-5", json!(0)),
        };
        json!({
            "kind": "turn", "runtime": runtime, "turnId": id,
            "sessionId": long_lists_session(session), "timestamp": timestamp,
            "model": model, "inputTokens": input, "outputTokens": LONG_LISTS_OUTPUT,
            "outputRecorded": true, "outputSource": "transcript",
            "cacheReadTokens": LONG_LISTS_CACHE_READ,
            "cacheWrite5mTokens": cache_write, "cacheWrite1hTokens": cache_write,
            "cacheWriteTokens": null, "thinkingTokens": null, "thread": "main", "agentType": null,
            "workingDirectory": format!("/work/{repository}-{directory:03}"),
            "branch": branch,
            "repository": format!("github.com/acme/{repository}"),
            "repositoryRule": "remote",
        })
        .to_string()
    };
    let mut lines = vec![r#"{"kind":"header","schema":2,"displayName":null}"#.to_string()];
    for i in 0..LONG_LISTS {
        let at = |hour: usize| format!("2026-10-01T{:02}:{:02}:00.000Z", hour + i / 60, i % 60);
        let (short, long) = (format!("short-{i:03}"), format!("long-{i:03}"));
        let branch = long_lists_branch(i);
        lines.push(turn(
            "codex",
            &short,
            i,
            at(0),
            1_000 + i,
            i,
            branch.clone(),
        ));
        let input = long_lists_input(i);
        lines.push(turn(
            "claude-code",
            &long,
            LONG_LISTS,
            at(12),
            input,
            i,
            branch,
        ));
    }
    let day_after = "2026-10-02T09:00:00.000Z".to_string();
    let main = "main".to_string();
    lines.push(turn(
        "claude-code",
        "main",
        LONG_LISTS + 1,
        day_after,
        1_000,
        0,
        main,
    ));
    saved_store("long-lists-store", &lines)
}

// The page's default selection with the Cost trend day 2026-10-01, the long session open, a pull
// request read of none with `main` its default branch, and `branch` as the branch filter.
fn long_lists_query(branch: serde_json::Value) -> crate::usage::summary::UsageQuery {
    let mut query = default_query_json(json!(20));
    query["costDay"] = json!("2026-10-01");
    query["session"] = json!(long_lists_session(LONG_LISTS));
    query["pullRequests"] = json!({ "read": { "defaultBranch": "main", "pullRequests": [] } });
    query["branch"] = branch;
    serde_json::from_value(query).expect("the query deserialises")
}

// The page's default selection: the last 30 days, every filter, the 30 days before them as the
// baseline, no comparison, and `session_limit` sessions.
fn default_query(session_limit: serde_json::Value) -> crate::usage::summary::UsageQuery {
    serde_json::from_value(default_query_json(session_limit)).expect("the query deserialises")
}

fn default_query_json(session_limit: serde_json::Value) -> serde_json::Value {
    json!({
        "zone": [{ "fromMs": 0, "offsetMs": 0 }],
        "range": { "kind": "between", "from": "2026-09-30", "to": "2026-10-29" },
        "today": "2026-10-29", "runtime": null,
        "repository": { "kind": "all" }, "branch": { "kind": "all" },
        "comparisonCost": false,
        "baseline": { "kind": "between", "from": "2026-08-31", "to": "2026-09-29" },
        "comparison": null, "costDay": null, "session": null,
        "sessionLimit": session_limit,
        "pullRequests": null, "workItems": null,
    })
}

// The open report the page sends for `open`, finished and with every stage reached.
fn report_for(open: u64) -> UsageOpenReport {
    UsageOpenReport {
        open,
        outcome: UsageOpenOutcome::Complete,
        round_trip_ms: Some(1212),
        parse_ms: Some(1200),
        add_up_ms: Some(300),
        paint_script_ms: Some(500),
        paint_frame_ms: Some(16),
        busy_wait_ms: 0,
        busy_polls: 0,
        rows: Some(7),
    }
}

// The size fields of the open line `open`'s report prints against the slot, up to the row count.
fn sizes_printed(open: u64, last_read: &Mutex<Option<NativeRead>>) -> String {
    let line = usage_open_line(&report_for(open), *lock_field(last_read));
    let from = line
        .find(" extent_bytes=")
        .expect("the line names extent_bytes");
    line[from..].trim_end_matches(" rows=7").trim().to_string()
}

// The sum is judged against 1,000,000 bytes, and a size that is missing is no size.
// Mutation: `>=` for `>`.
#[test]
fn the_open_line_flags_an_open_over_one_megabyte() {
    let read = |extent_bytes, wire_bytes| NativeRead {
        open: 1,
        read_ms: 4,
        encode_ms: 3,
        extent_bytes,
        wire_bytes,
    };
    let sizes = |native: NativeRead| {
        let line = usage_open_line(&report_for(1), Some(native));
        line.split_once("busy_polls=0 ")
            .and_then(|(_, tail)| tail.strip_suffix(" rows=7"))
            .unwrap_or_else(|| panic!("an unexpected line: {line}"))
            .to_string()
    };
    assert_eq!(
        sizes(read(999_999, Some(1))),
        "extent_bytes=999999 wire_bytes=1 over_budget=false"
    );
    assert_eq!(
        sizes(read(1_000_000, Some(1))),
        "extent_bytes=1000000 wire_bytes=1 over_budget=true"
    );
    assert_eq!(
        sizes(read(1_000_000, None)),
        "extent_bytes=unavailable wire_bytes=unavailable over_budget=unavailable"
    );
}

// A report prints sizes only for the open they were measured in: the extent of open 2 replaced the
// slot of open 1, and open 1's summary is not open 2's. Mutation: ignore `open`.
#[test]
fn a_report_for_another_open_prints_its_sizes_unavailable() {
    let (_tmp, file) = synthesised_store(40, 4);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let query = default_query(json!(20));
    extent_measured(&locks, &file, Some(1), &last_read).unwrap();
    extent_measured(&locks, &file, Some(2), &last_read).unwrap();
    summary_measured(
        &locks,
        &file,
        &query,
        revision,
        Some(1),
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    let unavailable = "extent_bytes=unavailable wire_bytes=unavailable over_budget=unavailable";
    assert_eq!(sizes_printed(1, &last_read), unavailable);
    assert_eq!(
        lock_field(&last_read)
            .expect("open 2's extent is held")
            .wire_bytes,
        None
    );
    assert_eq!(sizes_printed(2, &last_read), unavailable);
    // The summary of the open the slot belongs to completes its sizes.
    let answer = summary_measured(
        &locks,
        &file,
        &query,
        revision,
        Some(2),
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    let extent_bytes = lock_field(&last_read).unwrap().extent_bytes;
    assert_eq!(
        sizes_printed(2, &last_read),
        format!(
            "extent_bytes={extent_bytes} wire_bytes={} over_budget=false",
            answer.len()
        )
    );
    assert_eq!(sizes_printed(1, &last_read), unavailable);
}

// The newest open's measurement stays when an older open's extent finishes after it, and that open's
// summary completes it. Mutation: let any extent replace the slot.
#[test]
fn an_older_open_finishing_last_leaves_the_newer_opens_measurement() {
    let (_tmp, file) = synthesised_store(40, 4);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let query = default_query(json!(20));
    extent_measured(&locks, &file, Some(2), &last_read).unwrap();
    extent_measured(&locks, &file, Some(1), &last_read).unwrap();
    summary_measured(
        &locks,
        &file,
        &query,
        revision,
        Some(2),
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    let held = lock_field(&last_read).expect("open 2's measurement is held");
    assert_eq!(held.open, 2);
    assert!(held.wire_bytes.is_some());
}

// A line prints no read or encode time, and no transfer, measured for another open.
// Mutation: ignore `open` in the times.
#[test]
fn an_open_line_prints_no_timings_measured_for_another_open() {
    let other = NativeRead {
        open: 1,
        read_ms: 7,
        encode_ms: 3,
        extent_bytes: 10,
        wire_bytes: Some(20),
    };
    let line = usage_open_line(&report_for(2), Some(other));
    for stage in ["native_read_ms", "encode_ms", "transfer_ms"] {
        assert!(
            line.contains(&format!("{stage}=unavailable")),
            "{stage} is unavailable in: {line}"
        );
    }
}

#[test]
fn summary_returns_all_tool_slices() {
    use serde_json::Value;

    let (_tmp, file) = synthesised_store(90, 9);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let check = |query: &Value, expected: [(Option<&str>, u64, f64); 4]| {
        let selection = serde_json::from_value(query.clone()).unwrap();
        let wire = summary_measured(
            &locks,
            &file,
            &selection,
            revision,
            None,
            &last_read,
            &AtomicBool::new(false),
        )
        .unwrap();
        let answer: Value = serde_json::from_str(&wire).unwrap();
        let others = answer["toolSummaries"]
            .as_array()
            .expect("toolSummaries must include every other tool selection");
        assert_eq!(others.len(), 3);
        for (runtime, turns, input) in expected {
            let summary = if json!(runtime) == query["runtime"] {
                &answer
            } else {
                let pair = others
                    .iter()
                    .find(|pair| pair[0] == json!(runtime))
                    .unwrap_or_else(|| panic!("missing summary for {runtime:?}"));
                &pair[1]
            };
            let total = &summary["figures"]["total"];
            assert_eq!(total["turns"], turns, "{runtime:?}");
            assert_eq!(
                total["tokens"]["input"].as_f64(),
                Some(input),
                "{runtime:?}"
            );
        }
    };

    // Turns 60 through 89 have 1,060 through 1,089 input tokens, every third Turn per tool.
    let month = [
        (None, 30, 32_235.0),
        (Some("claude-code"), 10, 10_735.0),
        (Some("codex"), 10, 10_745.0),
        (Some("antigravity"), 10, 10_755.0),
    ];
    let mut query = default_query_json(json!(20));
    check(&query, month);
    query["runtime"] = json!("codex");
    check(&query, month);

    // September 30 has Turn 60 and a Codex allowance reading without a Codex Turn.
    let mut day = default_query_json(json!(20));
    day["range"]["to"] = json!("2026-09-30");
    check(
        &day,
        [
            (None, 1, 1_060.0),
            (Some("claude-code"), 1, 1_060.0),
            (Some("codex"), 0, 0.0),
            (Some("antigravity"), 0, 0.0),
        ],
    );
}

// An ordinary open of a busy store: 20,000 Turns over 90 days in 400 sessions, with the page's
// default selection, whose sessions are cut to 20.
#[test]
fn a_representative_open_answers_under_one_megabyte() {
    let (_tmp, file) = synthesised_store(20_000, 400);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let extent = extent_measured(&locks, &file, Some(1), &last_read).unwrap();
    let summary = summary_measured(
        &locks,
        &file,
        &default_query(json!(20)),
        revision,
        Some(1),
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        extent.len() + summary.len() < 1_000_000,
        "the open answered {} + {} bytes",
        extent.len(),
        summary.len()
    );
    assert!(sizes_printed(1, &last_read).ends_with("over_budget=false"));
}

// An answer that outgrows the budget is flagged, never trimmed: the cut and the uncut answer carry
// the same figures. Mutation: let `sessionLimit` fall back to null, so the cut answer is oversized.
#[test]
fn an_oversized_answer_keeps_exact_figures_and_is_flagged() {
    let (_tmp, file) = synthesised_store(20_000, 5_000);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let cut = summary_measured(
        &locks,
        &file,
        &default_query(json!(20)),
        revision,
        None,
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    let extent = extent_measured(&locks, &file, Some(1), &last_read).unwrap();
    let whole = summary_measured(
        &locks,
        &file,
        &default_query(json!(null)),
        revision,
        Some(1),
        &last_read,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(
        extent.len() + whole.len() > 1_000_000,
        "the precondition: {} + {} bytes must exceed the budget",
        extent.len(),
        whole.len()
    );
    assert!(cut.len() < whole.len());
    let figures_total = |answer: &str| {
        serde_json::from_str::<serde_json::Value>(answer).unwrap()["figures"]["total"].clone()
    };
    assert!(!figures_total(&whole).is_null());
    assert_eq!(figures_total(&whole), figures_total(&cut));
    assert_eq!(
        sizes_printed(1, &last_read),
        format!(
            "extent_bytes={} wire_bytes={} over_budget=true",
            extent.len(),
            whole.len()
        )
    );
}

// Each long list answers its first page of 100 in display order with its total; the Branch list
// says whether the picked branch has usage before the branch filter, repository paths wait to be
// asked for, unlinked work counts every branch by reason, the unlinked flows answer their totals
// alone, and the Turn scale is the whole session's. Every expectation is the long-lists store's
// arithmetic.
#[test]
fn every_long_list_answers_its_first_page_with_its_total() {
    use serde_json::Value;

    // A list's items through `each`, null where the answer holds no list.
    fn items(list: &Value, each: impl Fn(&Value) -> Value) -> Value {
        list.as_array()
            .map_or(Value::Null, |list| list.iter().map(each).collect())
    }

    let (_tmp, file) = long_lists_store();
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let answer = |branch| -> Value {
        let query = long_lists_query(branch);
        serde_json::from_str(
            &summary_measured(
                &locks,
                &file,
                &query,
                revision,
                None,
                &last_read,
                &AtomicBool::new(false),
            )
            .unwrap(),
        )
        .unwrap()
    };
    const PAGE: usize = 100;
    // Display order is the reverse of arrival: the hostile name, then `feature/b-001` upwards,
    // then `main`.
    let first_page: Vec<String> = (0..PAGE)
        .map(|k| long_lists_branch(LONG_LISTS - 1 - k))
        .collect();
    let named_branches = LONG_LISTS + 1;

    for (branch, picked_has_usage) in [
        (json!({ "kind": "all" }), Value::Null),
        (
            json!({ "kind": "value", "value": "feature/b-180" }),
            json!(true),
        ),
        (
            json!({ "kind": "value", "value": "feature/none" }),
            json!(false),
        ),
    ] {
        assert_eq!(
            answer(branch.clone())["branches"],
            json!({
                "items": first_page,
                "total": named_branches,
                "pickedHasUsage": picked_has_usage,
            }),
            "the Branch list for {branch}"
        );
    }

    let all = answer(json!({ "kind": "all" }));
    assert!(
        all.get("paths").is_none(),
        "repository paths wait to be asked for"
    );

    let scoped = &all["pullRequests"]["scoped"];
    let unlinked = &scoped["unlinked"];
    assert_eq!(
        json!({
            "items": items(&unlinked["items"], |row| {
                json!([row["branch"], row["reason"], row["tally"]["turns"]])
            }),
            "total": unlinked["total"],
        }),
        json!({
            "items": first_page
                .iter()
                .map(|branch| json!([branch, "No matching PR", 2]))
                .collect::<Vec<_>>(),
            "total": named_branches,
        }),
        "unlinked rows by branch, each a Codex Turn and a long-session Turn"
    );
    let mut by_reason: Option<Vec<(String, u64)>> =
        serde_json::from_value(scoped["unlinkedBranches"].clone()).ok();
    if let Some(by_reason) = by_reason.as_mut() {
        by_reason.sort();
    }
    assert_eq!(
        by_reason,
        Some(vec![
            ("Main/default-branch work".to_string(), 1),
            ("No matching PR".to_string(), LONG_LISTS as u64),
        ]),
        "every named branch counted by its reason"
    );
    let flow = |runtime: &str, outcome: &str| -> Value {
        scoped["flows"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| entry[0] == runtime)
            .and_then(|entry| entry[1].as_array()?.iter().find(|o| o[0] == outcome))
            .map_or(Value::Null, |entry| {
                json!({
                    "turns": entry[1]["tally"]["turns"],
                    "tokens": entry[1]["tally"]["tokens"],
                    "groups": entry[1]["groups"],
                })
            })
    };
    // Every Turn reads 100 cache read and 10 output, and no cache write or thinking.
    let tokens = |input: f64, cache_read: f64, output: f64| {
        json!({
            "input": input, "cacheRead": cache_read, "cacheWrite5m": 0.0, "cacheWrite1h": 0.0,
            "cacheWrite": 0.0, "output": output, "thinking": 0.0,
        })
    };
    for (runtime, outcome, turns, counts) in [
        // The default-branch Turn: 1,000 input.
        (
            "claude-code",
            "default-branch",
            1,
            tokens(1_000.0, 100.0, 10.0),
        ),
        // The long session's 250 Turns: 1,000 + j for j 0..249 (281,125), less Turn 180's 1,180, plus its 9,000.
        (
            "claude-code",
            "unlinked-branch",
            LONG_LISTS,
            tokens(288_945.0, 25_000.0, 2_500.0),
        ),
        // The 250 Codex Turns: 1,000 + i for i 0..249.
        (
            "codex",
            "unlinked-branch",
            LONG_LISTS,
            tokens(281_125.0, 25_000.0, 2_500.0),
        ),
    ] {
        assert_eq!(
            flow(runtime, outcome),
            json!({ "turns": turns, "tokens": counts, "groups": [] }),
            "the {runtime} {outcome} flow"
        );
    }

    // The long session is the costliest; the one-Turn sessions follow, the largest input first.
    let sessions = &all["costDay"]["sessions"];
    let ranked: Vec<String> = std::iter::once(long_lists_session(LONG_LISTS))
        .chain((0..LONG_LISTS).rev().map(long_lists_session))
        .take(PAGE)
        .collect();
    assert_eq!(
        json!({
            "ranked": items(&sessions["ranked"], |session| session["id"].clone()),
            "count": sessions["count"],
            "unpriced": sessions["unpriced"],
        }),
        json!({ "ranked": ranked, "count": LONG_LISTS + 1, "unpriced": 0 }),
        "the Cost trend day's sessions"
    );

    let session = &all["session"];
    let turns: Vec<String> = (0..PAGE)
        .map(|j| serde_json::to_string(&["claude-code", &format!("long-{j:03}")]).unwrap())
        .collect();
    assert_eq!(
        json!({
            "items": items(&session["turns"]["items"], |turn| turn["identity"].clone()),
            "total": session["turns"]["total"],
        }),
        json!({ "items": turns, "total": LONG_LISTS }),
        "the long session's Turns in time order"
    );
    assert_eq!(
        session["peak"],
        json!(long_lists_input(180) + LONG_LISTS_CACHE_READ + LONG_LISTS_OUTPUT),
        "the Turn scale is the long session's Turn 180, on its second page"
    );
}

// The long-lists store's branch at display position `k`: the hostile name, `feature/b-001` upwards,
// then `main`.
fn long_lists_branch_at(k: usize) -> String {
    if k == LONG_LISTS {
        "main".to_string()
    } else {
        long_lists_branch(LONG_LISTS - 1 - k)
    }
}

// The page `list` answers from `offset` as JSON, `list` as the page sends it.
fn page_answer(
    locks: &UsageLocks,
    file: &Path,
    query: &crate::usage::summary::UsageQuery,
    list: serde_json::Value,
    offset: u32,
    revision: u64,
) -> Result<serde_json::Value, UsageFailure> {
    let list: PageList = serde_json::from_value(list).expect("the list deserialises");
    page_measured(locks, file, query, &list, offset, revision)
        .map(|answer: String| serde_json::from_str(&answer).expect("a page is JSON"))
}

// Every long list continues past its first page, a page at a time, to its total in display order,
// and answers no items with the same total at or past its end; paths follow the repositories in
// the order sent, a search counts only its matches, and a page while the store is held
// exclusively is busy.
// Every expectation is the long-lists store's arithmetic.
#[test]
fn usage_page_continues_each_list_to_its_total_in_order() {
    use serde_json::Value;

    const PAGE: usize = 100;
    let (_tmp, file) = long_lists_store();
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let query = long_lists_query(json!({ "kind": "all" }));
    let page = |list: Value, offset: u32| {
        page_answer(&locks, &file, &query, list, offset, revision).unwrap()
    };
    // The answer with each item through `each`, null where the answer holds no list.
    let projected = |answer: Value, each: &dyn Fn(&Value) -> Value| {
        json!({
            "items": answer["items"]
                .as_array()
                .map_or(Value::Null, |items| items.iter().map(each).collect()),
            "total": answer["total"],
        })
    };
    // The items from `offset` that the list's display position `at` gives, at most a page of them.
    let expected = |at: &dyn Fn(usize) -> Value, total: usize, offset: usize| {
        let start = offset.min(total);
        json!({
            "items": (start..total.min(start + PAGE)).map(at).collect::<Vec<_>>(),
            "total": total,
        })
    };
    let whole = |item: &Value| item.clone();
    let row = |row: &Value| json!([row["branch"], row["reason"], row["tally"]["turns"]]);
    let id = |session: &Value| session["id"].clone();
    let identity = |turn: &Value| turn["identity"].clone();

    let named_rows = |k: usize| match k {
        LONG_LISTS => json!(["main", "Main/default-branch work", 1]),
        _ => json!([long_lists_branch_at(k), "No matching PR", 2]),
    };
    let codex_rows = |k: usize| json!([long_lists_branch_at(k), "No matching PR", 1]);
    // The long session is the costliest; the one-Turn sessions follow, the largest input first.
    let ranked = |r: usize| match r {
        0 => json!(long_lists_session(LONG_LISTS)),
        _ => json!(long_lists_session(LONG_LISTS - r)),
    };
    let turns =
        |j: usize| json!(serde_json::to_string(&["claude-code", &format!("long-{j:03}")]).unwrap());
    type List<'a> = (
        &'a str,
        Value,
        &'a dyn Fn(&Value) -> Value,
        &'a dyn Fn(usize) -> Value,
        usize,
    );
    let lists: [List<'_>; 5] = [
        (
            "branches",
            json!({ "kind": "branches", "search": "" }),
            &whole,
            &|k| json!(long_lists_branch_at(k)),
            LONG_LISTS + 1,
        ),
        (
            "unlinked rows",
            json!({ "kind": "unlinked", "flow": null }),
            &row,
            &named_rows,
            LONG_LISTS + 1,
        ),
        (
            "codex unlinked-branch rows",
            json!({
                "kind": "unlinked",
                "flow": { "runtime": "codex", "outcome": "unlinked-branch" },
            }),
            &row,
            &codex_rows,
            LONG_LISTS,
        ),
        (
            "day sessions",
            json!({ "kind": "daySessions" }),
            &id,
            &ranked,
            LONG_LISTS + 1,
        ),
        (
            "session Turns",
            json!({ "kind": "sessionTurns" }),
            &identity,
            &turns,
            LONG_LISTS,
        ),
    ];
    for (name, list, each, at, total) in lists {
        for offset in [100, 200, 250, 300] {
            assert_eq!(
                projected(page(list.clone(), offset), each),
                expected(at, total, offset as usize),
                "the {name} from {offset}"
            );
        }
    }

    // Paths of `github.com/acme/zeta` (150), then of `github.com/acme/alpha` (100), as sent.
    let path = |p: usize| match p {
        0..150 => json!(["github.com/acme/zeta", format!("/work/zeta-{p:03}")]),
        _ => json!([
            "github.com/acme/alpha",
            format!("/work/alpha-{:03}", p - 150)
        ]),
    };
    for offset in [0, 100, 250] {
        assert_eq!(
            page(
                json!({
                    "kind": "paths",
                    "repositories": ["github.com/acme/zeta", "github.com/acme/alpha"],
                }),
                offset,
            ),
            expected(&path, LONG_LISTS, offset as usize),
            "the paths from {offset}"
        );
    }

    // Paths of `github.com/acme/alpha` (100), then of `github.com/acme/zeta` (150), as sent in reverse.
    let reversed_path = |p: usize| match p {
        0..100 => json!(["github.com/acme/alpha", format!("/work/alpha-{p:03}")]),
        _ => json!(["github.com/acme/zeta", format!("/work/zeta-{:03}", p - 100)]),
    };
    for offset in [0, 100, 250] {
        assert_eq!(
            page(
                json!({
                    "kind": "paths",
                    "repositories": ["github.com/acme/alpha", "github.com/acme/zeta"],
                }),
                offset,
            ),
            expected(&reversed_path, LONG_LISTS, offset as usize),
            "the reversed paths from {offset}"
        );
    }

    // `b-1` matches `feature/b-100` to `feature/b-199` alone.
    assert_eq!(
        page(json!({ "kind": "branches", "search": "b-1" }), 0),
        json!({
            "items": (100..200).map(long_lists_branch_at).collect::<Vec<_>>(),
            "total": 100,
        }),
        "the branches matching b-1"
    );

    let running = locks.writer.lock().unwrap();
    let excluded = locks.access.write().unwrap();
    assert_eq!(
        serde_json::to_value(
            page_answer(
                &locks,
                &file,
                &query,
                json!({ "kind": "branches", "search": "" }),
                100,
                revision
            )
            .unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "busy" })
    );
    drop((running, excluded));
}

// A page asked for while the data folder holds only a usage file waiting to be migrated answers
// no-usage-file and leaves the folder as it was. Mutation: `open_store` for `open_ready`.
#[test]
fn a_page_on_pending_history_writes_nothing() {
    use std::collections::BTreeMap;

    let tmp = TempDir::new("page-pending-history");
    let data = tmp.0.join("data");
    let file = data.join(USAGE_FILE);
    let turn = json!({
        "kind": "turn", "runtime": "codex", "turnId": "turn-0",
        "sessionId": long_lists_session(0), "timestamp": "2026-10-01T09:00:00.000Z",
        "model": "gpt-5.5", "inputTokens": 1000, "outputTokens": 10,
        "outputRecorded": true, "outputSource": "transcript", "cacheReadTokens": 100,
        "cacheWrite5mTokens": null, "cacheWrite1hTokens": null, "cacheWriteTokens": null,
        "thinkingTokens": null, "thread": "main", "agentType": null,
        "workingDirectory": "/work/zeta-000", "branch": "feature/b-001",
        "repository": "github.com/acme/zeta", "repositoryRule": "remote",
    });
    write(
        &file,
        &format!("{{\"kind\":\"header\",\"schema\":2,\"displayName\":null}}\n{turn}\n"),
    );
    let listing = || -> BTreeMap<String, u64> {
        fs::read_dir(&data)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                let name = entry.file_name().to_string_lossy().into_owned();
                (name, entry.metadata().unwrap().len())
            })
            .collect()
    };
    let before = listing();
    assert_eq!(
        page_answer(
            &UsageLocks::default(),
            &file,
            &long_lists_query(json!({ "kind": "all" })),
            json!({ "kind": "branches", "search": "" }),
            0,
            0,
        )
        .map_err(|failure| serde_json::to_value(failure).unwrap()),
        Err(json!({ "kind": "no-usage-file" }))
    );
    assert_eq!(listing(), before, "the data folder is unchanged");
}

// The page's call reaches `usage_page` through the registered handler: a page of the ledger in the
// app data folder, busy while the store is held exclusively, and a list of no known kind refused.
#[test]
fn the_registered_usage_page_answers_a_page_busy_and_a_malformed_list() {
    use serde_json::Value;

    let (_tmp, file) = long_lists_store();
    let revision = stored_revision(&file);
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().app.app_directories_override =
        Some(tauri::utils::config::AppDirectoriesOverride::Root(
            file.parent()
                .expect("the usage file sits in the data folder")
                .to_path_buf(),
        ));
    let app = tauri::test::mock_builder()
        .manage(UsageState::default())
        .invoke_handler(tauri::generate_handler![usage_page])
        .build(context)
        .expect("the test app builds");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("the main window builds");
    let url = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let call = |list: Value| {
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "usage_page".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(json!({
                    "query": default_query_json(json!(20)),
                    "list": list,
                    "offset": 100,
                    "revision": revision,
                })),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    };
    let branches = json!({ "kind": "branches", "search": "" });

    let answer: Value = call(branches.clone())
        .expect("the page answers")
        .deserialize()
        .expect("the body is JSON");
    assert_eq!(
        answer,
        json!({
            "items": (100..200).map(long_lists_branch_at).collect::<Vec<_>>(),
            "total": LONG_LISTS + 1,
        })
    );

    let usage = app.state::<UsageState>();
    let running = usage.locks.writer.lock().unwrap();
    let excluded = usage.locks.access.write().unwrap();
    assert_eq!(call(branches).err(), Some(json!({ "kind": "busy" })));
    drop((running, excluded));

    let refused = call(json!({ "kind": "nope" })).err();
    assert!(
        refused.as_ref().is_some_and(Value::is_string),
        "a malformed list is refused with a message: {refused:?}"
    );
}

// A selection stops every unfinished selection read with a lower number, whatever order they arrived
// in: a read with no number is never stopped, and a number no higher than those before it stops
// nothing, as after a page reload. Mutations: remove the check in `read_turns`; drop
// `number < selection`; keep only the last flag.
#[test]
fn a_later_selection_stops_only_the_read_before_it() {
    let (_tmp, file) = synthesised_store(90, 9);
    let locks = UsageLocks::default();
    let revision = stored_revision(&file);
    let last_read = Mutex::new(None);
    let query = default_query(json!(20));
    let read = |stop: &AtomicBool| {
        summary_measured(&locks, &file, &query, revision, None, &last_read, stop)
    };
    let selections = SelectionReads::default();

    let first = selections.begin(Some(1));
    let unnumbered = selections.begin(None);
    let second = selections.begin(Some(2));
    assert!(matches!(read(&first), Err(UsageFailure::Cancelled)));
    let answer = read(&unnumbered).expect("a read with no number answers");
    assert_eq!(read(&second).expect("the latest selection answers"), answer);

    let reloaded = selections.begin(Some(1));
    assert_eq!(read(&reloaded).expect("the lower number answers"), answer);
    assert_eq!(read(&second).expect("the higher number answers"), answer);

    let third = selections.begin(Some(3));
    assert!(matches!(read(&second), Err(UsageFailure::Cancelled)));
    assert!(matches!(read(&reloaded), Err(UsageFailure::Cancelled)));
    assert_eq!(read(&third).expect("the highest selection answers"), answer);
}

// The page's `selection` reaches the reads in progress through the registered handler, and a call
// without one stops none. Mutation: pass `None` to `begin`.
#[test]
fn the_registered_usage_summary_stops_the_selection_before_it() {
    let (_tmp, file) = synthesised_store(90, 9);
    let revision = stored_revision(&file);
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().app.app_directories_override =
        Some(tauri::utils::config::AppDirectoriesOverride::Root(
            file.parent()
                .expect("the usage file sits in the data folder")
                .to_path_buf(),
        ));
    let app = tauri::test::mock_builder()
        .manage(UsageState::default())
        .invoke_handler(tauri::generate_handler![usage_summary])
        .build(context)
        .expect("the test app builds");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("the main window builds");
    let url = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let call = |selection: Option<u64>| {
        let mut body = json!({
            "query": default_query_json(json!(20)),
            "revision": revision,
            "open": null,
        });
        if let Some(selection) = selection {
            body["selection"] = json!(selection);
        }
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "usage_summary".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    };
    let earlier = app.state::<UsageState>().selections.begin(Some(1));

    call(None).expect("a read with no number answers");
    assert!(!earlier.load(Ordering::Relaxed));
    call(Some(2)).expect("the numbered read answers");
    assert!(earlier.load(Ordering::Relaxed));
}

// Mutation: call `listen` before the run.
#[test]
fn a_refused_regenerate_never_listens() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let telemetry = TelemetryListener::default();
    let listens = std::cell::Cell::new(0);
    let refusal = |trigger| {
        let Err(error) = regenerate_then_listen(
            &UsageLocks::default(),
            &home.join(".claude"),
            &no_codex(&home),
            &home,
            &data,
            None,
            trigger,
            &telemetry,
            save,
            |_| listens.set(listens.get() + 1),
        ) else {
            panic!("the run is refused");
        };
        serde_json::to_value(error).unwrap()
    };
    assert_eq!(
        refusal(RegenerateTrigger::Launch),
        json!({ "kind": "not-started" })
    );
    assert!(!data.exists(), "a launch with no history reads nothing");

    let empty = tmp.0.join("empty-claude");
    fs::create_dir_all(empty.join("projects")).unwrap();
    regenerate_into(&empty, &home, &data, None);
    pause_recording(&data);
    let stored = store_text(&data);
    for trigger in [
        RegenerateTrigger::Launch,
        RegenerateTrigger::Open,
        RegenerateTrigger::Press,
    ] {
        assert_eq!(refusal(trigger), json!({ "kind": "recording-paused" }));
    }
    assert_eq!(store_text(&data), stored, "a paused run reads no log");
    assert_eq!(listens.get(), 0);
}

// The page's `open` trigger, deserialized as the command receives it.
fn open_trigger() -> RegenerateTrigger {
    serde_json::from_value(json!("open")).unwrap()
}

// `usage_regenerate`'s body over the fixture home's Claude Code folder, its listener's start counted
// in `listens`, so no port is opened. A refusal is answered as the page receives it.
fn run_counted(
    home: &Path,
    data: &Path,
    trigger: RegenerateTrigger,
    telemetry: &TelemetryListener,
    listens: &std::cell::Cell<u32>,
) -> Result<(), serde_json::Value> {
    regenerate_then_listen(
        &UsageLocks::default(),
        &home.join(".claude"),
        &no_codex(home),
        home,
        data,
        None,
        trigger,
        telemetry,
        save,
        |_| listens.set(listens.get() + 1),
    )
    .map(|_| ())
    .map_err(|error| serde_json::to_value(error).unwrap())
}

// Someone's own file named `usage-delete-ended` records no delete.
// Mutations: `open` answers `not-started` with no history, as `launch` does; `deletion_ended`
// counts anything at `usage-delete-ended`.
#[test]
fn the_first_open_reads_the_logs_and_then_listens_once() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    // The store as it stood at each start of the listener.
    let mut listened = Vec::new();
    regenerate_then_listen(
        &UsageLocks::default(),
        &home.join(".claude"),
        &no_codex(&home),
        &home,
        &data,
        None,
        open_trigger(),
        &TelemetryListener::default(),
        save,
        |data_dir| listened.push(store_text(data_dir)),
    )
    .expect("the first open reads");
    assert_eq!(listened, [expected_file(&home)]);

    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    write(&data.join("usage-delete-ended"), "an earlier export");
    let mut listened = Vec::new();
    regenerate_then_listen(
        &UsageLocks::default(),
        &home.join(".claude"),
        &no_codex(&home),
        &home,
        &data,
        None,
        open_trigger(),
        &TelemetryListener::default(),
        save,
        |data_dir| listened.push(store_text(data_dir)),
    )
    .expect("the first open reads beside a non-empty usage-delete-ended");
    assert_eq!(
        listened,
        [expected_file(&home)],
        "the first open beside a non-empty usage-delete-ended"
    );
}

// A fresh listener stands for a restart, so only what is on disk can refuse the read.
// Mutations: drop the `usage-deleted` check; call `listen` before the run.
#[test]
fn open_after_a_delete_reads_nothing_until_press() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let delete = || {
        delete_usage_data(
            &UsageLocks::default(),
            &data,
            &Arc::new(TelemetryListener::default()),
        )
        .expect("the delete succeeds")
    };
    delete();
    assert_eq!(
        fs::read(data.join("usage-deleted")).ok(),
        Some(Vec::new()),
        "the delete records itself in an empty usage-deleted file"
    );

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    assert_eq!(run(open_trigger()), Err(json!({ "kind": "not-started" })));
    assert!(
        !data.join(STORE_FILE).exists(),
        "a refused open reads nothing"
    );
    assert_eq!(listens.get(), 0);
    assert_eq!(run(RegenerateTrigger::Press), Ok(()));
    assert_eq!(store_text(&data), expected_file(&home));
    assert_eq!(listens.get(), 1);

    delete();
    assert_eq!(run(open_trigger()), Err(json!({ "kind": "not-started" })));
    assert!(
        !data.join(STORE_FILE).exists(),
        "a refused open reads nothing"
    );
    assert_eq!(listens.get(), 1);
}

// new behaviour: history restored after a delete is neither migrated nor read by an extent read, a launch or an
// opening. Mutation: `history_exists` or `open_store` ignores `usage-deleted`.
#[test]
fn a_backup_restored_after_a_delete_waits_for_press() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    delete_usage_data(
        &UsageLocks::default(),
        &data,
        &Arc::new(TelemetryListener::default()),
    )
    .expect("the delete succeeds");
    fs::copy(LEGACY_STORE, data.join(USAGE_FILE)).unwrap();

    assert_eq!(
        extent_measured(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            Some(1),
            &Mutex::new(None)
        )
        .map(|_| ()),
        Err(UsageFailure::NoUsageFile),
        "an extent read leaves the restored history alone"
    );
    assert!(!data.join(STORE_FILE).exists());

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    for trigger in [RegenerateTrigger::Launch, open_trigger()] {
        assert_eq!(run(trigger), Err(json!({ "kind": "not-started" })));
        assert!(
            !data.join(STORE_FILE).exists(),
            "a refused run reads nothing"
        );
    }
    assert_eq!(listens.get(), 0);

    assert_eq!(run(RegenerateTrigger::Press), Ok(()));
    assert_eq!(listens.get(), 1);
    assert!(data.join("usage-migrated.json").exists());
    // A Turn only the restored history holds: no log in the fixture home names it.
    assert!(store_text(&data).contains("\"turnId\":\"req_legacy_opus\""));
}

// An earlier build's delete left `usage-migrated.json` and no `usage-deleted`.
// Mutation: drop the `usage-migrated.json` check.
#[test]
fn open_after_an_earlier_build_deleted_a_migrated_store_reads_nothing() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    write(&data.join("usage-migrated.json"), "marker");
    let listens = std::cell::Cell::new(0);
    assert_eq!(
        run_counted(
            &home,
            &data,
            open_trigger(),
            &TelemetryListener::default(),
            &listens
        ),
        Err(json!({ "kind": "not-started" }))
    );
    assert!(
        !data.join(STORE_FILE).exists(),
        "a refused open reads nothing"
    );
    assert_eq!(listens.get(), 0);
}

// Mutation: create the marker with a write that follows a link.
#[cfg(unix)]
#[test]
fn a_link_at_the_deletion_marker_refuses_the_delete_and_blocks_open() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    write(&data.join("usage-telemetry.jsonl"), "spool");
    let target = tmp.0.join("outside");
    write(&target, "outside");
    std::os::unix::fs::symlink(&target, data.join("usage-deleted")).unwrap();
    let store = fs::read(data.join(STORE_FILE)).unwrap();

    let answer = delete_usage_data(
        &UsageLocks::default(),
        &data,
        &Arc::new(TelemetryListener::default()),
    );

    assert_eq!(
        answer.map_err(|error| serde_json::to_value(error).unwrap()["kind"].clone()),
        Err(json!("io"))
    );
    assert_eq!(fs::read(data.join(STORE_FILE)).unwrap(), store);
    assert_eq!(
        fs::read(data.join("usage-telemetry.jsonl")).unwrap(),
        b"spool"
    );
    // With no store left, the link alone has to block the read.
    fs::remove_file(data.join(STORE_FILE)).unwrap();
    for name in ["usage.sqlite3-wal", "usage.sqlite3-shm"] {
        let _ = fs::remove_file(data.join(name));
    }
    let listens = std::cell::Cell::new(0);
    assert_eq!(
        run_counted(
            &home,
            &data,
            open_trigger(),
            &TelemetryListener::default(),
            &listens
        ),
        Err(json!({ "kind": "not-started" }))
    );
    assert!(
        !data.join(STORE_FILE).exists(),
        "a refused open reads nothing"
    );
    assert_eq!(listens.get(), 0);
    assert_eq!(fs::read(&target).unwrap(), b"outside");
}

// The main store is gone and a `-shm` entry is left, so the store still refuses to open.
// Mutation: drop the `usage-deleted` check.
#[test]
fn open_after_a_partial_delete_reads_nothing_and_never_listens() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    write(&data.join("usage.sqlite3"), "store");
    write(&data.join("usage.sqlite3-wal"), "wal");
    write(&data.join("usage.sqlite3-shm").join("inside.txt"), "inside");
    write(&data.join("usage-telemetry.jsonl"), "spool");
    let deleted = delete_usage_data(
        &UsageLocks::default(),
        &data,
        &Arc::new(TelemetryListener::default()),
    );
    assert_eq!(
        deleted.map_err(|error| serde_json::to_value(error).unwrap()["file"].clone()),
        Err(json!("usage.sqlite3-shm"))
    );
    assert!(!data.join(STORE_FILE).exists());

    let listens = std::cell::Cell::new(0);
    assert_eq!(
        run_counted(
            &home,
            &data,
            open_trigger(),
            &TelemetryListener::default(),
            &listens
        ),
        Err(json!({ "kind": "not-started" }))
    );
    assert_eq!(listens.get(), 0);
    assert_eq!(
        fs::read(data.join("usage.sqlite3-shm").join("inside.txt")).unwrap(),
        b"inside"
    );
    assert_eq!(
        open_store(&data).map(|_| ()),
        Err(UsageFailure::UsageStoreCorrupt)
    );
}

// A delete that cannot remove the store: the marker is written and `usage.sqlite3` survives.
fn fail_to_delete(data: &Path) {
    let deleted = crate::usage::delete_usage_data_with(
        &UsageLocks::default(),
        data,
        &Arc::new(TelemetryListener::default()),
        |_| Err(std::io::ErrorKind::PermissionDenied.into()),
    );
    assert_eq!(
        deleted.map_err(|error| serde_json::to_value(error).unwrap()["file"].clone()),
        Err(json!("usage.sqlite3")),
        "the delete fails on the store"
    );
}

fn delete_all(data: &Path) {
    delete_usage_data(
        &UsageLocks::default(),
        data,
        &Arc::new(TelemetryListener::default()),
    )
    .expect("the delete succeeds");
}

// An empty marker beside a store is also what an earlier build's delete left.
// Mutation: drop the in-force check in `regenerate_on_request`.
#[test]
fn a_failed_delete_reads_nothing_and_never_listens_until_press() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    fail_to_delete(&data);
    add_transcript(
        &home,
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
        "req-unread-1",
    );
    let stored = store_text(&data);

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    for (case, trigger) in [
        ("launch", RegenerateTrigger::Launch),
        ("open", open_trigger()),
    ] {
        assert_eq!(
            run(trigger),
            Err(json!({ "kind": "delete-in-force" })),
            "{case} after a failed delete"
        );
        assert_eq!(store_text(&data), stored, "{case} reads no log");
        assert_eq!(listens.get(), 0, "{case} opens no listener");
    }

    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press ends the delete"
    );
    assert!(
        store_text(&data).contains("\"turnId\":\"req-unread-1\""),
        "press reads the logs"
    );
    assert_eq!(listens.get(), 1, "press starts the listener");
}

// Mutation: call `end_deletion` before `regenerate`.
#[test]
fn a_refused_press_leaves_the_delete_in_force() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    fail_to_delete(&data);
    pause_recording(&data);

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    assert_eq!(
        run(RegenerateTrigger::Press),
        Err(json!({ "kind": "recording-paused" })),
        "press while Recording is Paused"
    );
    assert_eq!(
        run(RegenerateTrigger::Launch),
        Err(json!({ "kind": "delete-in-force" })),
        "launch after the refused press"
    );
    assert_eq!(listens.get(), 0, "nothing opens the listener");
}

// Mutations: ignore `end_deletion`'s error; drop its check after the rename (the hard link case);
// drop its check of `usage-delete-ended` before the rename (the non-empty file case there); let a
// non-empty `usage-deleted` go on to the rename (the first case).
#[test]
fn a_delete_that_cannot_be_ended_stays_in_force() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let deleted = data.join("usage-deleted");
    let ended = data.join("usage-delete-ended");

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    let press_is_refused = |case: &str, marker: &str| {
        assert_eq!(
            run(RegenerateTrigger::Press).map_err(|error| error["kind"].clone()),
            Err(json!("io")),
            "press over {case}"
        );
        assert_eq!(
            fs::read_to_string(&deleted).ok().as_deref(),
            Some(marker),
            "usage-deleted is untouched by a press over {case}"
        );
        assert_eq!(listens.get(), 0, "no listener opens over {case}");
    };

    write(&deleted, "someone's file");
    press_is_refused("a non-empty usage-deleted", "someone's file");
    assert!(
        fs::symlink_metadata(&ended).is_err(),
        "a non-empty usage-deleted is not moved"
    );

    write(&deleted, "");
    fs::create_dir(&ended).unwrap();
    assert_eq!(
        run(RegenerateTrigger::Launch),
        Err(json!({ "kind": "delete-in-force" })),
        "launch with a folder at usage-delete-ended"
    );
    press_is_refused("a folder at usage-delete-ended", "");
    assert!(ended.is_dir(), "the folder survives");

    fs::remove_dir(&ended).unwrap();
    write(&ended, "an earlier export");
    press_is_refused("a non-empty usage-delete-ended", "");
    assert_eq!(
        fs::read(&ended).unwrap(),
        b"an earlier export",
        "the file at usage-delete-ended survives"
    );

    // POSIX rename between two links to one file succeeds and moves nothing.
    #[cfg(unix)]
    {
        fs::remove_file(&ended).unwrap();
        fs::hard_link(&deleted, &ended).unwrap();
        press_is_refused("a hard link at usage-delete-ended", "");
    }
}

// Mutations: omit `end_deletion`; save no rows in `regenerate`'s `StoreUpdate`.
#[test]
fn launches_refresh_again_after_a_delete_and_a_regenerate() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    delete_all(&data);

    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press after a delete"
    );
    assert_eq!(listens.get(), 1, "press starts the listener");

    for (transcript, request_id, listened) in [
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "req-after-1", 2),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", "req-after-2", 3),
    ] {
        add_transcript(&home, transcript, request_id);
        let turn = format!("\"turnId\":\"{request_id}\"");
        assert!(
            !store_text(&data).contains(&turn),
            "{request_id} is not read before the launch"
        );
        assert_eq!(
            run(RegenerateTrigger::Launch),
            Ok(()),
            "launch for {request_id}"
        );
        assert!(
            store_text(&data).contains(&turn),
            "the launch reads {request_id}"
        );
        assert_eq!(
            listens.get(),
            listened,
            "the launch for {request_id} starts the listener"
        );
    }
}

// The second Press moves the marker over the empty `usage-delete-ended` the first one left.
// Mutation: make `deletion_in_force` false when `usage-delete-ended` exists.
#[test]
fn a_second_delete_after_a_regenerate_is_in_force_until_press() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    delete_all(&data);
    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press after the first delete"
    );

    fail_to_delete(&data);
    assert_eq!(
        run(RegenerateTrigger::Launch),
        Err(json!({ "kind": "delete-in-force" })),
        "launch after the second delete"
    );
    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press after the second delete"
    );
    assert_eq!(
        run(RegenerateTrigger::Launch),
        Ok(()),
        "launch after the second press"
    );
}

// Mutations: drop `deletion_ended` from `deletion_recorded`; drop it from `migration_pending`.
#[test]
fn an_ended_delete_still_reads_nothing_without_a_store_until_press() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let listens = std::cell::Cell::new(0);
    let run = |trigger| {
        run_counted(
            &home,
            &data,
            trigger,
            &TelemetryListener::default(),
            &listens,
        )
    };
    delete_all(&data);
    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press after a delete"
    );
    fs::remove_file(data.join(STORE_FILE)).unwrap();
    for name in ["usage.sqlite3-wal", "usage.sqlite3-shm"] {
        let _ = fs::remove_file(data.join(name));
    }

    assert_eq!(
        run(open_trigger()),
        Err(json!({ "kind": "not-started" })),
        "open with no store"
    );
    assert!(!data.join(STORE_FILE).exists(), "open creates no store");

    fs::copy(LEGACY_STORE, data.join(USAGE_FILE)).unwrap();
    assert_eq!(
        run(RegenerateTrigger::Launch),
        Err(json!({ "kind": "not-started" })),
        "launch with a restored usage.jsonl"
    );
    assert!(!data.join(STORE_FILE).exists(), "launch creates no store");

    assert_eq!(
        run(RegenerateTrigger::Press),
        Ok(()),
        "press with a restored usage.jsonl"
    );
    assert!(
        store_text(&data).contains("\"turnId\":\"req_legacy_opus\""),
        "press migrates the restored history"
    );
}

// The lock is held across the calls, so a body that did run would answer `busy` rather than read
// this machine's logs. Mutation: default the argument to `Press`.
#[test]
fn the_registered_regenerate_refuses_a_missing_or_unknown_trigger() {
    use serde_json::Value;

    let tmp = TempDir::new("usage-regenerate-trigger");
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(tmp.0.join("data")),
    );
    let app = tauri::test::mock_builder()
        .manage(UsageState::default())
        .invoke_handler(tauri::generate_handler![usage_regenerate])
        .build(context)
        .expect("the test app builds");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("the main window builds");
    let url = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let usage = app.state::<UsageState>();
    let _running = usage.locks.writer.lock().unwrap();
    for body in [json!({}), json!({ "trigger": "nope" })] {
        let refused = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "usage_regenerate".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body.clone()),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .err();
        assert!(
            refused.as_ref().is_some_and(Value::is_string),
            "{body} is refused with a message: {refused:?}"
        );
    }
}

// A cancelled save dialog answers nothing, so no export is written.
// Mutation: supply a default destination when the dialog answers nothing.
#[test]
fn a_cancelled_save_dialog_names_no_export_target() {
    assert_eq!(chosen_target(None), None);
}

// The CSV goes only to the path the person picked, unchanged.
// Mutation: replace or drop the picked path.
#[test]
fn the_picked_save_path_is_the_export_target() {
    let picked = PathBuf::from("/picked/flowgauge-usage-turns.csv");
    assert_eq!(
        chosen_target(Some(FilePath::Path(picked.clone()))),
        Some(picked)
    );
}

const LEGACY_STORE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-store/legacy.jsonl"
);

// An app whose data folder holds the legacy history, which the first export migrates into the
// store, and a separate folder the save dialog's answers point into.
fn export_app() -> (
    TempDir,
    PathBuf,
    PathBuf,
    tauri::App<tauri::test::MockRuntime>,
) {
    let tmp = TempDir::new("usage-export-command");
    let data = tmp.0.join("data");
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&chosen).unwrap();
    fs::copy(LEGACY_STORE, data.join(USAGE_FILE)).unwrap();
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(data.clone()),
    );
    let app = tauri::test::mock_builder()
        .manage(UsageState::default())
        .build(context)
        .expect("the test app builds");
    (tmp, data, chosen, app)
}

// The Turns the legacy history holds, as a query over the day of its Turn.
fn legacy_turns_query() -> UsageQuery {
    let mut query = default_query_json(json!(20));
    query["range"] = json!({ "kind": "between", "from": "2026-07-30", "to": "2026-07-30" });
    query["today"] = json!("2026-07-30");
    serde_json::from_value(query).expect("the query deserialises")
}

fn names_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

// Beside the usage file, the data folder gains only the store and the migration marker the first export writes.
fn assert_data_folder_gained_only_the_store(data: &Path) {
    for name in names_in(data) {
        assert!(
            name == USAGE_FILE
                || name == crate::usage::database::MARKER_FILE
                || name.starts_with(STORE_FILE),
            "the data folder gained {name}"
        );
    }
}

// A cancelled save dialog is a cancelled export: nothing is written anywhere.
// Mutation: the command's closure supplies a default destination when the dialog answers nothing.
#[test]
fn a_cancelled_full_export_writes_nothing() {
    let (_tmp, data, chosen, app) = export_app();
    let asked = std::cell::Cell::new(false);
    let result = usage_export_to(app.handle(), |_| {
        asked.set(true);
        None
    });
    assert_eq!(
        serde_json::to_value(result.unwrap_err()).unwrap(),
        json!({ "kind": "cancelled" })
    );
    assert!(asked.get(), "the dialog was asked");
    assert_eq!(names_in(&chosen), Vec::<String>::new());
    assert_data_folder_gained_only_the_store(&data);
}

// A cancelled save dialog is a cancelled Turns export: nothing is written anywhere.
// Mutation: the Turns command's closure supplies a default destination when the dialog answers
// nothing.
#[test]
fn a_cancelled_turns_export_writes_nothing() {
    let (_tmp, data, chosen, app) = export_app();
    let asked = std::cell::Cell::new(false);
    let result = usage_export_turns_to(app.handle(), &legacy_turns_query(), 0, |_| {
        asked.set(true);
        None
    });
    assert_eq!(
        serde_json::to_value(result.unwrap_err()).unwrap(),
        json!({ "kind": "cancelled" })
    );
    assert!(asked.get(), "the dialog was asked");
    assert_eq!(names_in(&chosen), Vec::<String>::new());
    assert_data_folder_gained_only_the_store(&data);
}

// The export reaches the path the person picked, asked for under the full export's file name, and
// no other path.
// Mutation: the command writes somewhere other than the picked path.
#[test]
fn the_full_export_writes_only_to_the_picked_path() {
    let (_tmp, data, chosen, app) = export_app();
    let picked = chosen.join("picked.jsonl");
    let asked_name = std::cell::RefCell::new(String::new());
    let result = usage_export_to(app.handle(), |name| {
        *asked_name.borrow_mut() = name.to_string();
        Some(FilePath::Path(picked.clone()))
    });
    assert!(result.is_ok());
    assert_eq!(*asked_name.borrow(), EXPORT_FILE_NAME);
    assert!(picked.is_file());
    assert_eq!(names_in(&chosen), vec!["picked.jsonl".to_string()]);
    assert_data_folder_gained_only_the_store(&data);
}

// The Turns export reaches the path the person picked, asked for under the Turns file name, as a
// CSV header and at least one row, and no other path.
// Mutation: the Turns command writes somewhere other than the picked path.
#[test]
fn the_turns_export_writes_only_to_the_picked_path() {
    let (_tmp, data, chosen, app) = export_app();
    let picked = chosen.join("picked.csv");
    let asked_name = std::cell::RefCell::new(String::new());
    let result = usage_export_turns_to(app.handle(), &legacy_turns_query(), 0, |name| {
        *asked_name.borrow_mut() = name.to_string();
        Some(FilePath::Path(picked.clone()))
    });
    assert!(result.is_ok());
    assert_eq!(*asked_name.borrow(), TURNS_EXPORT_FILE_NAME);
    assert_eq!(names_in(&chosen), vec!["picked.csv".to_string()]);
    let text = fs::read_to_string(&picked).unwrap();
    assert!(
        text.lines().count() >= 2,
        "a CSV header line and a row: {text}"
    );
    assert_data_folder_gained_only_the_store(&data);
}

// A refresh of the extent belongs to no open, so the open's report still prints its own sizes.
// Mutation: clear or fill the slot when `open` is `None`.
#[test]
fn an_extent_for_no_open_leaves_the_measurement_alone() {
    let tmp = TempDir::new("extent-no-open");
    let home = tmp.home();
    let data = tmp.0.join("data");
    add_transcript(&home, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "req-1");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let last_read = Mutex::new(Some(NativeRead {
        open: 3,
        read_ms: 11,
        encode_ms: 12,
        extent_bytes: 13,
        wire_bytes: Some(14),
    }));

    let answer = extent_measured(
        &UsageLocks::default(),
        &data.join(USAGE_FILE),
        None,
        &last_read,
    )
    .expect("the extent answers");

    let extent: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(extent["turns"], json!(1));
    let held = lock_field(&last_read).expect("the measurement is still held");
    assert_eq!(
        (
            held.open,
            held.read_ms,
            held.encode_ms,
            held.extent_bytes,
            held.wire_bytes
        ),
        (3, 11, 12, 13, Some(14))
    );
}

// The Turns legacy.jsonl holds that have a date; the extent refuses its undated one.
const DATED_LEGACY_TURNS: usize = 5;

// A data folder whose dated legacy history was migrated by a read that could not write its marker, since
// `MARKER_TEMP` was already there. Answers the folder.
fn migrated_without_marker(tmp: &TempDir, locks: &UsageLocks) -> PathBuf {
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let dated: String = fs::read_to_string(LEGACY_STORE)
        .unwrap()
        .lines()
        .filter(|line| !line.contains("req_legacy_undated"))
        .map(|line| format!("{line}\n"))
        .collect();
    fs::write(data.join(USAGE_FILE), dated).unwrap();
    fs::write(data.join(MARKER_TEMP), "planted").unwrap();
    assert_eq!(
        legacy_turns_read(locks, &data),
        Ok(json!(DATED_LEGACY_TURNS))
    );
    assert!(!data.join(MARKER_FILE).exists());
    data
}

const MARKER_FILE: &str = "usage-migrated.json";
const MARKER_TEMP: &str = "usage-migrated.json.tmp";

// The Turns the extent counts, or its failure as the page receives it.
fn legacy_turns_read(locks: &UsageLocks, data: &Path) -> Result<Value, Value> {
    extent_measured(locks, &data.join(USAGE_FILE), None, &Mutex::new(None))
        .map(|answer| serde_json::from_str::<Value>(&answer).unwrap()["turns"].clone())
        .map_err(|failure| serde_json::to_value(failure).unwrap())
}

// A regenerate holds the writer from its first look at the logs to its commit, and until then every
// read answers the last commit whole. Mutation: reads take the writer lock.
#[test]
fn reads_answer_the_last_commit_while_a_regenerate_is_saving() {
    let tmp = TempDir::new("reads-mid-save");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let locks = UsageLocks::default();
    add_transcript(&home, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "req-1");
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let revision = stored_revision(&data.join(USAGE_FILE));
    let before = reads(&locks, &data, revision);
    assert_eq!(turns_read(&before), [json!(1), json!(1), json!(1)]);

    add_transcript(&home, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", "req-2");
    let mut during = None;
    regenerate_with_writer(&locks, &home, &data, |conn, update| {
        during = Some(reads(&locks, &data, revision));
        save(conn, update)
    })
    .expect("the regenerate succeeds");

    let during = during.expect("the regenerate reached its save");
    assert_eq!(
        turns_read(&during),
        [json!(1), json!(1), json!(1)],
        "the extent, summary and page during the save"
    );
    assert_eq!(during, before);
    let after = reads(&locks, &data, stored_revision(&data.join(USAGE_FILE)));
    assert_eq!(turns_read(&after), [json!(2), json!(2), json!(2)]);
}

// The figures on screen carry the revision of their extent, and a summary or page from a later
// commit would mix two stores. Each regenerate below stores one new Turn, so the revisions are 1
// and 2. Mutation: skip the comparison.
#[test]
fn a_summary_or_page_for_an_earlier_revision_answers_usage_changed() {
    let tmp = TempDir::new("reads-earlier-revision");
    let home = tmp.home();
    let data = tmp.0.join("data");
    let locks = UsageLocks::default();
    for (transcript, request_id) in [
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "req-1"),
        ("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", "req-2"),
    ] {
        add_transcript(&home, transcript, request_id);
        regenerate_into(&home.join(".claude"), &home, &data, None);
    }

    let changed = json!({ "kind": "usage-changed" });
    assert_eq!(
        turns_read(&reads(&locks, &data, 1)),
        [json!(2), changed.clone(), changed],
        "the extent, and the summary and page of revision 1"
    );
    let current = reads(&locks, &data, 2);
    assert_eq!(turns_read(&current), [json!(2), json!(2), json!(2)]);
    let extent: Value = serde_json::from_str(current[0].as_ref().unwrap()).unwrap();
    assert_eq!(extent["revision"], json!(2));
}

// Mutation: answer `no-usage-file` without trying the writer.
#[test]
fn with_no_store_a_read_is_busy_during_the_first_scan_then_reports_no_usage_file() {
    let tmp = TempDir::new("reads-first-scan");
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let locks = UsageLocks::default();

    let running = locks.writer.lock().unwrap();
    let busy = json!({ "kind": "busy" });
    assert_eq!(
        turns_read(&reads(&locks, &data, 0)),
        [busy.clone(), busy.clone(), busy]
    );
    drop(running);
    let none = json!({ "kind": "no-usage-file" });
    assert_eq!(
        turns_read(&reads(&locks, &data, 0)),
        [none.clone(), none.clone(), none]
    );
    assert_eq!(names_in(&data), Vec::<String>::new());
}

// The store is ready and only the marker's retry waits, so a scan is no reason to refuse the read.
// Mutation: answer `busy` when the writer is held.
#[test]
fn a_migrated_store_without_its_marker_still_answers_mid_scan() {
    let tmp = TempDir::new("reads-unwritten-marker");
    let locks = UsageLocks::default();
    let data = migrated_without_marker(&tmp, &locks);

    let _running = locks.writer.lock().unwrap();
    assert_eq!(
        legacy_turns_read(&locks, &data),
        Ok(json!(DATED_LEGACY_TURNS))
    );
}

// The launch below still has the marker to write, so it opens the store as a migration does.
// Mutation: migrate without `access`.
#[test]
fn a_migration_waits_for_a_running_read_and_refuses_new_ones() {
    use std::sync::mpsc::channel;
    use std::time::Duration;

    const HANG_GUARD: Duration = Duration::from_secs(30);
    let tmp = TempDir::new("migration-excludes-reads");
    let home = tmp.home();
    fs::create_dir_all(home.join(".claude/projects")).unwrap();
    let locks = UsageLocks::default();
    let data = migrated_without_marker(&tmp, &locks);
    fs::remove_file(data.join(MARKER_TEMP)).unwrap();

    std::thread::scope(|threads| {
        let (entered, reading) = channel();
        // Dropped if an assertion below fails, which ends the read.
        let (release, released) = channel::<()>();
        let (locks, home, data) = (&locks, &home, &data);
        let reader = threads.spawn(move || {
            read_snapshot(locks, data, false, None, |conn, _| {
                let _ = entered.send(());
                let _ = released.recv();
                Ok(conn
                    .query_row("SELECT count(*) FROM turns", [], |row| row.get::<_, i64>(0))
                    .unwrap())
            })
        });
        reading
            .recv_timeout(HANG_GUARD)
            .expect("hang guard: the read never started");

        let (finish, finished) = channel();
        threads.spawn(move || {
            let outcome = regenerate_with_writer(locks, home, data, save)
                .map(|status| status.rows)
                .map_err(|failure| serde_json::to_value(failure).unwrap());
            let _ = finish.send(outcome);
        });
        // The migration either answers beside the read or waits for it, and std's RwLock refuses a
        // new reader while a writer waits.
        let guard = Instant::now() + HANG_GUARD;
        let beside_the_read = loop {
            if let Ok(outcome) = finished.try_recv() {
                break Some(outcome);
            }
            if locks.access.try_read().is_err() {
                break None;
            }
            assert!(
                Instant::now() < guard,
                "hang guard: the migration neither answered nor waited"
            );
            std::thread::yield_now();
        };
        assert_eq!(
            beside_the_read, None,
            "the migration answered while a read was running"
        );
        assert!(!data.join(MARKER_FILE).exists());

        drop(release);
        assert_eq!(
            finished
                .recv_timeout(HANG_GUARD)
                .expect("hang guard: the migration never answered"),
            Ok(DATED_LEGACY_TURNS)
        );
        assert_eq!(reader.join().unwrap(), Ok(DATED_LEGACY_TURNS as i64));
        assert!(data.join(MARKER_FILE).is_file());
    });

    let _migrating = locks.access.write().unwrap();
    let busy = json!({ "kind": "busy" });
    assert_eq!(
        turns_read(&reads(&locks, &data, 0)),
        [busy.clone(), busy.clone(), busy]
    );
}
