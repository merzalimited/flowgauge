use super::*;
use crate::test_support::TempDir;
use crate::usage::database::{open_store, STORE_FILE};
use crate::usage::store::USAGE_FILE;
use crate::usage::summary::{usage_summary, UsageQuery};
use crate::usage::test_support::{
    fixture_home, path_text, pause_recording, regenerate_into, store_text, stored_revision,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const LEGACY: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-store/legacy.jsonl"
);
// legacy.jsonl as Export writes it, by hand: Turns by timestamp, runtime and Turn id, and each
// percentage as a decimal.
const LEGACY_EXPORT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-store/legacy-export.jsonl"
);

// The files that hold GitHub data in the app data folder; the last two are the ones an earlier version left.
const GITHUB_DATA_FILES: [&str; 5] = [
    "desktop.sqlite3",
    "desktop.sqlite3-wal",
    "desktop.sqlite3-shm",
    "github-usage-pull-request-list.json",
    "github-ci-cache.json",
];

// An app data folder holding pre-store history, which the first export migrates.
fn data_holding_legacy(tmp: &TempDir) -> PathBuf {
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    fs::copy(LEGACY, data.join(USAGE_FILE)).unwrap();
    data
}

fn file_names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn wire(result: Result<String, UsageFailure>) -> Result<String, Value> {
    result.map_err(|failure| serde_json::to_value(failure).unwrap())
}

#[test]
fn export_streams_the_existing_format_from_the_store() {
    let tmp = TempDir::new("export-format");
    let data = data_holding_legacy(&tmp);
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    let target = chosen.join(EXPORT_FILE_NAME);
    assert_eq!(
        wire(export(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            || { Some(target.clone()) }
        )),
        Ok(path_text(&target))
    );
    assert_eq!(
        String::from_utf8(fs::read(&target).unwrap()).unwrap(),
        fs::read_to_string(LEGACY_EXPORT).unwrap()
    );
    assert_eq!(file_names(&chosen), [EXPORT_FILE_NAME]);
    assert_eq!(
        fs::read(data.join(USAGE_FILE)).unwrap(),
        fs::read(LEGACY).unwrap()
    );
}

// The backup is the only copy of the history from before the store; Export never writes over it.
// Mutations: drop `usage-delete-ended`, `desktop.sqlite3`, `github-usage-pull-request-list.json` or
// `github-ci-cache.json` from `app_owned`.
#[test]
fn export_refuses_an_app_owned_target() {
    let tmp = TempDir::new("export-reserved");
    let data = data_holding_legacy(&tmp);
    let backup = data.join(USAGE_FILE);
    assert_eq!(
        wire(export(&UsageLocks::default(), &backup, || Some(
            backup.clone()
        ))),
        Err(json!({ "kind": "export-target-reserved" }))
    );
    assert_eq!(fs::read(&backup).unwrap(), fs::read(LEGACY).unwrap());
    let deletion_marker = data.join("usage-deleted");
    assert_eq!(
        wire(export(&UsageLocks::default(), &backup, || {
            Some(deletion_marker.clone())
        })),
        Err(json!({ "kind": "export-target-reserved" }))
    );
    assert!(!deletion_marker.exists());
    let ended_marker = data.join("usage-delete-ended");
    assert_eq!(
        wire(export(&UsageLocks::default(), &backup, || {
            Some(ended_marker.clone())
        })),
        Err(json!({ "kind": "export-target-reserved" })),
        "an export to usage-delete-ended"
    );
    assert!(!ended_marker.exists());
    for name in GITHUB_DATA_FILES {
        let target = data.join(name);
        fs::write(&target, b"saved GitHub data").unwrap();
        assert_eq!(
            wire(export(&UsageLocks::default(), &backup, || Some(
                target.clone()
            ))),
            Err(json!({ "kind": "export-target-reserved" })),
            "an export to {name}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"saved GitHub data", "{name}");
    }
}

// Paused stops reading, never the history already kept. Mutation: refuse Export while Paused.
#[test]
fn paused_store_still_exports() {
    let tmp = TempDir::new("export-paused");
    let data = data_holding_legacy(&tmp);
    let usage_file = data.join(USAGE_FILE);
    let locks = UsageLocks::default();
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    let first = chosen.join("first.jsonl");
    assert_eq!(
        wire(export(&locks, &usage_file, || Some(first.clone()))),
        Ok(path_text(&first))
    );
    pause_recording(&data);
    let target = chosen.join(EXPORT_FILE_NAME);
    assert_eq!(
        wire(export(&locks, &usage_file, || Some(target.clone()))),
        Ok(path_text(&target))
    );
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        fs::read_to_string(LEGACY_EXPORT).unwrap()
    );
}

// A stored Turn with a negative token count fails the export after the lines before it are
// written, which must reach neither the existing target nor a leftover file beside it.
#[test]
fn export_stream_failure_keeps_the_existing_target() {
    let tmp = TempDir::new("export-stream-failure");
    let data = data_holding_legacy(&tmp);
    let usage_file = data.join(USAGE_FILE);
    let locks = UsageLocks::default();
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    let target = chosen.join(EXPORT_FILE_NAME);
    assert_eq!(
        wire(export(&locks, &usage_file, || Some(target.clone()))),
        Ok(path_text(&target))
    );
    // Sorts after both July and August Turns, so the stream fails part-way.
    Connection::open(data.join(STORE_FILE))
        .unwrap()
        .execute(
            "INSERT INTO turns (kind, runtime, turn_id, session_id, timestamp, model, \
             input_tokens, output_tokens, thread, working_directory, repository_rule) \
             VALUES ('turn', 'codex', 'turn-negative', 'session', '2026-08-15T00:00:00Z', \
             'gpt-5.6-luna', -1, 0, 'main', '/work', 'unattributed')",
            [],
        )
        .unwrap();
    fs::write(&target, "an earlier export\n").unwrap();

    assert_eq!(
        wire(export(&locks, &usage_file, || Some(target.clone()))),
        Err(json!({ "kind": "usage-store-corrupt" }))
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "an earlier export\n");
    assert_eq!(file_names(&chosen), [EXPORT_FILE_NAME]);
}

#[test]
fn export_copies_store_bytes() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let store = data.join(USAGE_FILE);
    let locks = UsageLocks::default();
    assert_eq!(
        serde_json::to_value(
            export(&locks, &store, || panic!("no dialog without a store")).unwrap_err()
        )
        .unwrap(),
        json!({ "kind": "no-usage-file" })
    );

    regenerate_into(&home.join(".claude"), &home, &data, Some("Ada"));
    let target = tmp.0.join("chosen/flowgauge-usage.jsonl");
    assert_eq!(
        serde_json::to_value(export(&locks, &store, || None).unwrap_err()).unwrap(),
        json!({ "kind": "cancelled" })
    );
    assert!(!target.exists());
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    assert_eq!(
        export(&locks, &store, || Some(target.clone())),
        Ok(path_text(&target))
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), store_text(&data));
}

// An export during a regenerate would copy the store as it stood before that run.
#[test]
fn export_while_regenerate_runs_is_busy() {
    let (tmp, home) = fixture_home();
    let data = tmp.0.join("data");
    let store = data.join(USAGE_FILE);
    regenerate_into(&home.join(".claude"), &home, &data, None);
    let target = tmp.0.join("chosen.jsonl");
    let locks = UsageLocks::default();
    let running = locks.writer.lock().unwrap();
    assert_eq!(
        serde_json::to_value(export(&locks, &store, || Some(target.clone())).unwrap_err()).unwrap(),
        json!({ "kind": "busy" })
    );
    assert!(!target.exists());
    drop(running);
    assert_eq!(
        export(&locks, &store, || Some(target.clone())),
        Ok(path_text(&target))
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), store_text(&data));
}

const PARITY: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/usage_summary_parity.json"
);

fn parity_case(name: &str) -> Value {
    let corpus: Vec<Value> =
        serde_json::from_str(&fs::read_to_string(PARITY).unwrap()).expect("the corpus is JSON");
    corpus
        .into_iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("the corpus holds a case named {name}"))
}

fn parity_lines(name: &str) -> Vec<Value> {
    parity_case(name)["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|line| serde_json::from_str(line.as_str().unwrap()).unwrap())
        .collect()
}

// An app data folder whose pending history is basic-30d's lines plus runtimes-codex's Codex Turn
// `resp_rt_sol`, with `req_haiku_dated_id`'s output a placeholder and formula-leading text in
// every free-text field of `req_before_first_epoch`.
fn data_holding_turns(tmp: &TempDir) -> PathBuf {
    let mut lines = parity_lines("basic-30d");
    for line in &mut lines {
        match line["turnId"].as_str() {
            Some("req_haiku_dated_id") => line["outputRecorded"] = json!(false),
            Some("req_before_first_epoch") => {
                line["model"] = json!("\t=SUM(1)");
                line["branch"] = json!("=HYPERLINK(\"http://x\",\"y\")");
                line["workingDirectory"] = json!("+1,2");
                line["repository"] = json!("-1");
                line["agentType"] = json!("@SUM(1)");
            }
            _ => {}
        }
    }
    lines.extend(
        parity_lines("runtimes-codex")
            .into_iter()
            .filter(|line| line["turnId"] == "resp_rt_sol"),
    );
    let data = tmp.0.join("data");
    fs::create_dir_all(&data).unwrap();
    let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
    fs::write(data.join(USAGE_FILE), text).unwrap();
    data
}

// basic-30d's query, in UTC, over `from` to `to` with the given repository and tool filters.
fn turns_query(from: &str, to: &str, repository: Value, runtime: Value) -> UsageQuery {
    let mut query = parity_case("basic-30d")["query"].clone();
    query["range"] = json!({ "kind": "between", "from": from, "to": to });
    query["repository"] = repository;
    query["runtime"] = runtime;
    serde_json::from_value(query).expect("the query deserialises")
}

// Q1: every repository and tool; the window also reads the two 2026-09-10 Turns, outside the range.
fn q1() -> UsageQuery {
    turns_query(
        "2026-09-11",
        "2026-09-14",
        json!({ "kind": "all" }),
        Value::Null,
    )
}

// Q2 for `claude-code`, Q3 for `antigravity`: github.com/acme/app over basic-30d's 30 days.
fn acme_app_by(runtime: &str) -> UsageQuery {
    turns_query(
        "2026-08-16",
        "2026-09-14",
        json!({ "kind": "value", "value": "github.com/acme/app" }),
        json!(runtime),
    )
}

// The rows of a CSV in which no cell is quoted, each as its cells by header name.
fn unquoted_rows(text: &str) -> Vec<HashMap<&str, &str>> {
    let body = text
        .strip_suffix("\r\n")
        .expect("the last row ends in CRLF");
    let mut lines = body.split("\r\n");
    let header: Vec<&str> = lines.next().unwrap().split(',').collect();
    lines
        .map(|line| {
            let cells: Vec<&str> = line.split(',').collect();
            assert_eq!(cells.len(), header.len(), "cells of {line:?}");
            header.iter().copied().zip(cells).collect()
        })
        .collect()
}

// A selection's totals as its CSV gives them. `output` leaves out a row whose `outputRecorded`
// is false, as the view does; `raw_output` sums the whole column.
#[derive(Debug, PartialEq)]
struct CsvTotals {
    turns: u64,
    sessions: u64,
    input: u64,
    raw_output: u64,
    output: u64,
    processed: u64,
}

fn csv_totals(rows: &[HashMap<&str, &str>]) -> CsvTotals {
    let sum = |column: &str, row_counts: fn(&HashMap<&str, &str>) -> bool| -> u64 {
        rows.iter()
            .filter(|row| row_counts(row))
            .map(|row| match row[column] {
                "" => 0,
                count => count.parse::<u64>().unwrap(),
            })
            .sum()
    };
    let input = sum("inputTokens", |_| true);
    let output = sum("outputTokens", |row| row["outputRecorded"] != "false");
    let caches: u64 = [
        "cacheReadTokens",
        "cacheWrite5mTokens",
        "cacheWrite1hTokens",
        "cacheWriteTokens",
    ]
    .iter()
    .map(|column| sum(column, |_| true))
    .sum();
    CsvTotals {
        turns: rows.len() as u64,
        sessions: rows
            .iter()
            .map(|row| row["sessionId"])
            .collect::<HashSet<_>>()
            .len() as u64,
        input,
        raw_output: sum("outputTokens", |_| true),
        output,
        processed: input + caches + output,
    }
}

// The CSV's Turn ids and totals equal the literals, the placeholder row keeps its raw count and
// flag, and the totals equal the figures the view answers for the same query.
fn assert_selection(
    data: &Path,
    query: &UsageQuery,
    csv: &str,
    turn_ids: &[&str],
    expected: CsvTotals,
) {
    let rows = unquoted_rows(csv);
    let ids: Vec<&str> = rows.iter().map(|row| row["turnId"]).collect();
    assert_eq!(ids, turn_ids);
    let placeholder = rows
        .iter()
        .find(|row| row["turnId"] == "req_haiku_dated_id")
        .expect("the selection holds the placeholder row");
    assert_eq!(
        (placeholder["outputTokens"], placeholder["outputRecorded"]),
        ("1000", "false")
    );
    let totals = csv_totals(&rows);
    assert_eq!(totals, expected);
    let conn = Connection::open(data.join(STORE_FILE)).unwrap();
    let summary = usage_summary(&conn, query).unwrap();
    let wire = serde_json::to_value(summary.wire(query)).unwrap();
    let figures = &wire["figures"];
    assert_eq!(
        [
            &figures["total"]["turns"],
            &figures["total"]["sessions"],
            &figures["total"]["tokens"]["input"],
            &figures["total"]["tokens"]["output"],
            &figures["tokensProcessed"],
        ]
        .map(Value::as_f64),
        [
            totals.turns,
            totals.sessions,
            totals.input,
            totals.output,
            totals.processed,
        ]
        .map(|total| Some(total as f64))
    );
}

#[test]
fn turns_export_writes_exactly_the_turns_the_view_selects() {
    let tmp = TempDir::new("turns-export");
    let data = data_holding_turns(&tmp);
    let usage_file = data.join(USAGE_FILE);
    let locks = UsageLocks::default();
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    let target = chosen.join(TURNS_EXPORT_FILE_NAME);
    let export_to_target = |query: &UsageQuery| {
        wire(export_turns(&locks, &usage_file, query, 0, || {
            Some(target.clone())
        }))
    };

    let q1 = q1();
    assert_eq!(export_to_target(&q1), Ok(path_text(&target)));
    let q1_bytes = fs::read(&target).unwrap();
    // basic-30d's 2026-09-12 to 2026-09-14 Turns and runtimes-codex's `resp_rt_sol`: input
    // 1000 + 10000 + 500 + 3000 + 100; output 2000 + 1000 + 100 + 400 + 50, less the placeholder's
    // 1000; processed adds cache read 20000 + 7000, 5m 1000 and cache write 300.
    assert_selection(
        &data,
        &q1,
        &String::from_utf8(q1_bytes.clone()).unwrap(),
        &[
            "req_sonnet5_null_1h",
            "req_haiku_dated_id",
            "req_unknown_model",
            "resp_rt_sol",
            "req_ttl_unknown",
        ],
        CsvTotals {
            turns: 5,
            sessions: 4,
            input: 14600,
            raw_output: 3550,
            output: 2550,
            processed: 45450,
        },
    );

    // A `.part` file this export did not create is neither written nor removed, and the target
    // keeps the last export.
    let part = chosen.join(format!("{TURNS_EXPORT_FILE_NAME}.part"));
    fs::write(&part, "held").unwrap();
    let q2 = acme_app_by("claude-code");
    assert_eq!(
        export_to_target(&q2),
        Err(json!({ "kind": "io", "error": "AlreadyExists" }))
    );
    assert_eq!(fs::read(&target).unwrap(), q1_bytes);
    assert_eq!(fs::read_to_string(&part).unwrap(), "held");
    fs::remove_file(&part).unwrap();

    assert_eq!(export_to_target(&q2), Ok(path_text(&target)));
    // basic-30d's github.com/acme/app Claude Code Turns from 2026-09-10 on: input
    // 1000 + 2000 + 10000 + 100; output 500 + 1000 + 1000 + 50, less the placeholder's 1000;
    // processed adds cache read 10000 + 5000 + 20000, 5m 2000, 1h 1000 and cache write 300.
    assert_selection(
        &data,
        &q2,
        &fs::read_to_string(&target).unwrap(),
        &[
            "req_opus5_priced",
            "req_sonnet5_proto_branch",
            "req_haiku_dated_id",
            "req_ttl_unknown",
        ],
        CsvTotals {
            turns: 4,
            sessions: 3,
            input: 13100,
            raw_output: 2550,
            output: 1550,
            processed: 52950,
        },
    );
    assert_eq!(file_names(&chosen), [TURNS_EXPORT_FILE_NAME]);
}

// Sign-off anti-regression test for the trust perimeter: transcript text a spreadsheet would run
// as a formula reaches the CSV as text. The row is basic-30d's `req_before_first_epoch` with the
// fixture's hostile edits; its absent start type and work item are empty cells.
#[test]
fn turns_export_neutralises_formula_cells() {
    let tmp = TempDir::new("turns-export-formula");
    let data = data_holding_turns(&tmp);
    let target = tmp.0.join(TURNS_EXPORT_FILE_NAME);
    let q4 = turns_query(
        "2026-07-20",
        "2026-07-20",
        json!({ "kind": "all" }),
        Value::Null,
    );
    assert_eq!(
        wire(export_turns(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            &q4,
            0,
            || Some(target.clone())
        )),
        Ok(path_text(&target))
    );
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        concat!(
            "kind,runtime,turnId,sessionId,timestamp,model,inputTokens,outputTokens,",
            "outputRecorded,outputSource,cacheReadTokens,cacheWrite5mTokens,cacheWrite1hTokens,",
            "cacheWriteTokens,thinkingTokens,thread,agentType,workingDirectory,branch,repository,",
            "repositoryRule,startType,codexWorkItem\r\n",
            "turn,claude-code,req_before_first_epoch,00000004-0000-4000-8000-000000000004,",
            "2026-07-20T10:00:00.000Z,'\t=SUM(1),100,100,true,transcript,0,0,0,,,main,'@SUM(1),",
            "\"'+1,2\",\"'=HYPERLINK(\"\"http://x\"\",\"\"y\"\")\",'-1,remote,,\r\n",
        )
    );
}

// A string starting with any of `=`, `+`, `-`, `@`, tab, CR, LF or their full-width forms gets a
// leading `'`; RFC 4180 quotes a cell holding a comma, quote, CR or LF and doubles its quotes.
#[test]
fn a_formula_leading_cell_is_written_as_text() {
    let cells = [
        (json!("=1"), "'=1"),
        (json!("+1"), "'+1"),
        (json!("-1"), "'-1"),
        (json!("@1"), "'@1"),
        (json!("\t1"), "'\t1"),
        (json!("\r1"), "\"'\r1\""),
        (json!("\n1"), "\"'\n1\""),
        (json!("\u{ff1d}1"), "'\u{ff1d}1"),
        (json!("\u{ff0b}1"), "'\u{ff0b}1"),
        (json!("\u{ff0d}1"), "'\u{ff0d}1"),
        (json!("\u{ff20}1"), "'\u{ff20}1"),
        // A spreadsheet that trims leading spaces before evaluating makes the lead after them a formula.
        (json!(" =SUM(1)"), "' =SUM(1)"),
        (json!("   +1"), "'   +1"),
        (json!(" \t@x"), "' \t@x"),
        (json!(" plain"), " plain"),
        (json!("a=1"), "a=1"),
        (json!(1000), "1000"),
        (json!(true), "true"),
        (Value::Null, ""),
        (json!("a,b"), "\"a,b\""),
        (json!("say \"hi\""), "\"say \"\"hi\"\"\""),
    ];
    for (value, cell) in cells {
        assert_eq!(csv_cell(&value), cell, "the cell of {value}");
    }
}

#[test]
fn turns_export_with_nothing_selected_writes_nothing_and_never_asks_for_a_target() {
    let tmp = TempDir::new("turns-export-empty");
    let data = data_holding_turns(&tmp);
    let chosen = tmp.0.join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    assert_eq!(
        wire(export_turns(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            &acme_app_by("antigravity"),
            0,
            || panic!("no dialog for an empty selection")
        )),
        Err(json!({ "kind": "nothing-selected" }))
    );
    assert_eq!(file_names(&chosen), Vec::<String>::new());
}

#[test]
fn turns_export_refuses_a_damaged_selected_turn_before_asking_for_a_target() {
    let tmp = TempDir::new("turns-export-damaged");
    let data = data_holding_turns(&tmp);
    let store = open_store(&data).unwrap().expect("the history migrates");
    let changed = store
        .conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'req_haiku_dated_id'",
            [],
        )
        .unwrap();
    assert_eq!(
        changed, 1,
        "the store holds the 2026-09-12 placeholder Turn"
    );
    drop(store);
    assert_eq!(
        wire(export_turns(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            &q1(),
            0,
            || panic!("no dialog for a damaged selection")
        )),
        Err(json!({ "kind": "usage-store-corrupt" }))
    );
}

// The view exports the figures it shows, so a store past their revision writes nothing. A migrated
// store has recorded no revision, which reads as 0, so 1 is another one. Mutation: ignore `revision`.
#[test]
fn turns_export_for_an_earlier_revision_answers_usage_changed() {
    let tmp = TempDir::new("turns-export-changed");
    let data = data_holding_turns(&tmp);
    let usage_file = data.join(USAGE_FILE);
    drop(open_store(&data).unwrap().expect("the history migrates"));
    let stored = stored_revision(&usage_file);
    let other = 1;
    assert_ne!(stored, other);
    let locks = UsageLocks::default();
    assert_eq!(
        wire(export_turns(&locks, &usage_file, &q1(), other, || panic!(
            "no dialog for another revision"
        ))),
        Err(json!({ "kind": "usage-changed" }))
    );
    let target = tmp.0.join(TURNS_EXPORT_FILE_NAME);
    assert_eq!(
        wire(export_turns(&locks, &usage_file, &q1(), stored, || Some(
            target.clone()
        ))),
        Ok(path_text(&target))
    );
    assert!(target.exists());
}

// Mutations: drop `desktop.sqlite3`, `github-usage-pull-request-list.json` or `github-ci-cache.json` from `app_owned`.
#[test]
fn turns_export_refuses_an_app_owned_target() {
    let tmp = TempDir::new("turns-export-reserved");
    let data = data_holding_turns(&tmp);
    let reserved = data.join(STORE_FILE);
    assert_eq!(
        wire(export_turns(
            &UsageLocks::default(),
            &data.join(USAGE_FILE),
            &q1(),
            0,
            || Some(reserved.clone())
        )),
        Err(json!({ "kind": "export-target-reserved" }))
    );
    for name in GITHUB_DATA_FILES {
        let target = data.join(name);
        fs::write(&target, b"saved GitHub data").unwrap();
        assert_eq!(
            wire(export_turns(
                &UsageLocks::default(),
                &data.join(USAGE_FILE),
                &q1(),
                0,
                || Some(target.clone())
            )),
            Err(json!({ "kind": "export-target-reserved" })),
            "an export to {name}"
        );
        assert_eq!(fs::read(&target).unwrap(), b"saved GitHub data", "{name}");
    }
}
