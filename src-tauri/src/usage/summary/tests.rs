use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, params_from_iter, Connection};
use serde_json::{json, Value};

use super::{
    usage_extent, usage_summary, Cost, Scan, Slice, UsageQuery, UsageSummary, DAY_TOOL_TURNS,
    DISTRIBUTED_SESSIONS,
};
use crate::test_support::TempDir;
use crate::usage::database::{create_store, save, stored_revision, write_usage_jsonl, StoreUpdate};
use crate::usage::failure::UsageFailure;
use crate::usage::store::{parse_store, USAGE_LINE_MAX_BYTES};
use crate::usage::UsageRow;

const CORPUS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/usage_summary_parity.json"
);

fn corpus() -> Vec<Value> {
    let text = std::fs::read_to_string(CORPUS).expect("the parity corpus is committed");
    serde_json::from_str(&text).expect("the parity corpus is JSON")
}

fn case(name: &str) -> Value {
    corpus()
        .into_iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("the corpus holds a case named {name}"))
}

// A store holding the turns of a case's usage-file lines, saved as the store saves them.
fn store_of(case: &Value) -> (TempDir, Connection) {
    let lines: Vec<&str> = case["lines"]
        .as_array()
        .expect("lines is an array")
        .iter()
        .map(|line| line.as_str().expect("a line is a string"))
        .collect();
    let parsed = parse_store(lines.join("\n").as_bytes()).expect("the lines are a usage file");
    let rows: Vec<UsageRow> = parsed.turns.into_values().collect();
    let tmp = TempDir::new("summary");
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
    .expect("the turns are saved");
    (tmp, conn)
}

fn query_of(value: &Value) -> UsageQuery {
    serde_json::from_value(value.clone()).expect("the query deserialises")
}

// The paths where the actual answer differs from the expected one. Integers compare exactly,
// every other number by exact equality of its double, and strings, including the decimal-string
// exact costs, by their text.
fn differences(path: &str, expected: &Value, actual: &Value, found: &mut Vec<String>) {
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            let expected_keys: BTreeSet<&String> = expected.keys().collect();
            let actual_keys: BTreeSet<&String> = actual.keys().collect();
            if expected_keys != actual_keys {
                found.push(format!(
                    "{path}: keys expected {expected_keys:?}, actual {actual_keys:?}"
                ));
                return;
            }
            for (key, expected) in expected {
                differences(&format!("{path}.{key}"), expected, &actual[key], found);
            }
        }
        (Value::Array(expected), Value::Array(actual)) => {
            if expected.len() != actual.len() {
                found.push(format!(
                    "{path}: length expected {}, actual {}",
                    expected.len(),
                    actual.len()
                ));
                return;
            }
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                differences(&format!("{path}[{index}]"), expected, actual, found);
            }
        }
        (Value::Number(expected), Value::Number(actual)) => {
            let same = if expected.is_f64() || actual.is_f64() {
                expected.as_f64() == actual.as_f64()
            } else {
                (expected.as_u64(), expected.as_i64()) == (actual.as_u64(), actual.as_i64())
            };
            if !same {
                found.push(format!("{path}: expected {expected}, actual {actual}"));
            }
        }
        (expected, actual) if expected == actual => {}
        (expected, actual) => found.push(format!("{path}: expected {expected}, actual {actual}")),
    }
}

// What the Usage view reads of an answer besides its pull requests and work items, which have their own tests.
const VIEW_FIELDS: [&str; 10] = [
    "figures",
    "dailyByTool",
    "sessionTurns",
    "baseline",
    "comparison",
    "branches",
    "paths",
    "allowance",
    "costDay",
    "session",
];

#[test]
fn summary_answers_every_view_field_of_the_parity_corpus() {
    for case in corpus() {
        let name = case["name"].as_str().expect("a case has a name");
        let (_tmp, conn) = store_of(&case);
        let summary = match usage_summary(&conn, &query_of(&case["query"])) {
            Ok(summary) => summary,
            Err(failure) => panic!("{name}: the summary is refused with {failure:?}"),
        };
        let actual = serde_json::to_value(&summary).expect("the summary serialises");
        let mut found = Vec::new();
        for field in VIEW_FIELDS {
            match actual.get(field) {
                Some(actual) => differences(field, &case["answer"][field], actual, &mut found),
                None => found.push(format!("{field}: missing from the answer")),
            }
        }
        found.truncate(20);
        assert!(
            found.is_empty(),
            "{name}: the answer differs from the JavaScript answer:\n{}",
            found.join("\n")
        );
    }
}

#[test]
fn a_query_with_an_unknown_field_is_refused() {
    let query = case("basic-30d")["query"].clone();
    assert!(serde_json::from_value::<UsageQuery>(query.clone()).is_ok());
    let mut extra = query;
    extra["offset"] = json!(20);
    assert!(
        serde_json::from_value::<UsageQuery>(extra).is_err(),
        "a field the query does not name is refused"
    );
}

// The plan SQLite chose for a scan, one line per step.
fn plan_of(conn: &Connection, sql: &str) -> Vec<String> {
    let mut statement = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .expect("the scan prepares");
    let bound = vec!["2026-01-01"; statement.parameter_count()];
    statement
        .query_map(params_from_iter(bound), |row| row.get::<_, String>(3))
        .expect("the plan reads")
        .map(|detail| detail.expect("a plan step is text"))
        .collect()
}

#[test]
fn scans_read_through_their_indexes() {
    let (_tmp, conn) = store_of(&case("basic-30d"));
    let scans = [
        (
            Scan::Window {
                from: "2026-09-01".into(),
                to: "2026-09-10".into(),
            },
            "INDEX turns_timestamp (timestamp>? AND timestamp<?)",
            "INDEX turns_timestamp (timestamp>? AND timestamp<?)",
        ),
        (
            Scan::Every,
            "INDEX turns_timestamp",
            "INDEX turns_timestamp (timestamp>? AND timestamp<?)",
        ),
        (
            Scan::Branch {
                repository: "github.com/acme/app".into(),
                branch: "main".into(),
            },
            "INDEX turns_branch (repository=? AND branch=?)",
            "INDEX turns_branch (repository=? AND branch=? AND timestamp>? AND timestamp<?)",
        ),
        (
            Scan::Repository {
                repository: "github.com/acme/app".into(),
            },
            "INDEX turns_repository (repository=?)",
            "INDEX turns_repository (repository=? AND timestamp>? AND timestamp<?)",
        ),
    ];
    for (scan, whole_index, slice_index) in scans {
        // A read is made of slices like this one, and whole only for the exactness fallback.
        let slice = Slice {
            scan: &scan,
            from: Some("2026-09-02"),
            to: Some("2026-09-03"),
        };
        for (sql, index) in [(scan.sql(), whole_index), (slice.sql(), slice_index)] {
            let plan = plan_of(&conn, &sql);
            assert!(
                plan.iter().any(|step| step.contains(index)),
                "the scan should use {index}: {plan:?}"
            );
            assert!(
                plan.iter().all(|step| !step.contains("TEMP B-TREE")),
                "the scan should need no sort: {plan:?}"
            );
        }
    }
}

// The basic case under the last 7 days to 2026-09-14, which leaves its 2026-07-20 turn outside the
// window and its 2026-09-10 turn inside.
fn week_of_basic() -> (TempDir, Connection, UsageQuery) {
    let basic = case("basic-30d");
    let mut query = basic["query"].clone();
    query["range"] = json!({"kind": "between", "from": "2026-09-08", "to": "2026-09-14"});
    let (tmp, conn) = store_of(&basic);
    (tmp, conn, query_of(&query))
}

fn refusal(conn: &Connection, query: &UsageQuery) -> Option<UsageFailure> {
    usage_summary(conn, query).err()
}

#[test]
fn a_damaged_turn_outside_the_window_is_never_read() {
    let (_tmp, conn, query) = week_of_basic();
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'req_before_first_epoch'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-07-20 turn");
    assert_eq!(refusal(&conn, &query), None);
}

#[test]
fn a_damaged_turn_inside_the_window_refuses_the_summary() {
    let (_tmp, conn, query) = week_of_basic();
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

#[test]
fn an_output_flag_other_than_zero_or_one_refuses_the_summary() {
    let (_tmp, conn, query) = week_of_basic();
    assert_eq!(refusal(&conn, &query), None);
    conn.execute_batch("PRAGMA ignore_check_constraints = ON")
        .unwrap();
    let changed = conn
        .execute(
            "UPDATE turns SET output_recorded = 2 WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

#[test]
fn a_count_the_view_cannot_read_inside_the_window_refuses_the_summary() {
    let (_tmp, conn, query) = week_of_basic();
    assert_eq!(refusal(&conn, &query), None);
    let beyond_two_to_the_53 = 9_007_199_254_740_992_i64;
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = ?1 WHERE turn_id = 'req_opus5_priced'",
            [beyond_two_to_the_53],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

// Mutation: read the model lossily.
#[test]
fn a_turn_whose_model_is_not_utf8_inside_the_window_refuses_the_summary() {
    let (_tmp, conn, query) = week_of_basic();
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET model = CAST(x'ff' AS TEXT) WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

#[test]
fn a_turn_before_1970_read_by_the_query_is_refused() {
    let basic = case("basic-30d");
    let mut query = basic["query"].clone();
    query["range"] = json!({"kind": "all"});
    let query = query_of(&query);
    let (_tmp, conn) = store_of(&basic);
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET timestamp = '1970-01-01T05:00:00+09:00' WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

#[test]
fn a_damaged_or_pre_1970_allowance_reading_in_the_range_refuses_the_summary() {
    let basic = case("basic-all-comparison");
    let query = query_of(&basic["query"]);
    let damaged: [(&str, f64, Option<i64>); 4] = [
        ("1969-12-31T23:59:59Z", 10.0, None),
        ("not a time", 10.0, None),
        ("2026-09-10T12:00:00Z", -1.0, None),
        ("2026-09-10T12:00:00Z", 10.0, Some(0)),
    ];
    for (timestamp, used_percent, resets_at) in damaged {
        let (_tmp, conn) = store_of(&basic);
        assert_eq!(refusal(&conn, &query), None);
        conn.execute(
            "INSERT INTO allowance_readings VALUES (?1, ?2, ?3)",
            params![timestamp, used_percent, resets_at],
        )
        .unwrap();
        assert_eq!(
            refusal(&conn, &query),
            Some(UsageFailure::UsageStoreCorrupt),
            "a reading at {timestamp} of {used_percent} resetting at {resets_at:?}"
        );
    }
}

#[test]
fn a_query_date_before_1970_is_refused() {
    let query = case("basic-30d")["query"].clone();
    let parses = |edit: &dyn Fn(&mut Value)| {
        let mut query = query.clone();
        edit(&mut query);
        serde_json::from_value::<UsageQuery>(query).is_ok()
    };
    assert!(parses(&|query| {
        query["range"]["from"] = json!("1970-01-01");
    }));
    assert!(!parses(&|query| {
        query["range"]["from"] = json!("1969-12-31");
    }));
    assert!(!parses(&|query| {
        query["today"] = json!("1969-12-31");
    }));
}

#[test]
fn a_zone_table_must_start_at_the_epoch_and_increase() {
    let query = case("basic-30d")["query"].clone();
    let parses = |zone: Value| {
        let mut query = query.clone();
        query["zone"] = zone;
        serde_json::from_value::<UsageQuery>(query).is_ok()
    };
    assert!(parses(json!([
        {"fromMs": 0, "offsetMs": 0},
        {"fromMs": 1000, "offsetMs": 86_399_999},
        {"fromMs": 2000, "offsetMs": -86_399_999}
    ])));
    assert!(!parses(json!([{"fromMs": 5, "offsetMs": 0}])));
    assert!(!parses(json!([
        {"fromMs": 0, "offsetMs": 0},
        {"fromMs": 1000, "offsetMs": 3_600_000},
        {"fromMs": 1000, "offsetMs": 0}
    ])));
    assert!(!parses(json!([{"fromMs": 0, "offsetMs": 86_400_000}])));
    assert!(!parses(json!([{"fromMs": 0, "offsetMs": -86_400_000}])));
}

#[test]
fn a_work_item_index_must_name_a_loaded_item() {
    let query = case("work-items-parents-launcher")["query"].clone();
    let count = query["workItems"]["items"]
        .as_array()
        .expect("items is an array")
        .len();
    let parses = |edit: &dyn Fn(&mut Value)| {
        let mut query = query.clone();
        edit(&mut query);
        serde_json::from_value::<UsageQuery>(query).is_ok()
    };
    assert!(parses(&|_| {}));
    assert!(!parses(&|query| {
        query["workItems"]["refs"][0][1] = json!(count);
    }));
    assert!(!parses(&|query| {
        query["workItems"]["parents"][0]["children"][0] = json!(count);
    }));
}

#[test]
fn pull_request_partitions_match_the_parity_corpus() {
    let cases = corpus();
    assert!(
        cases
            .iter()
            .any(|case| !case["answer"]["pullRequests"].is_null()),
        "the corpus holds pull request cases"
    );
    for case in cases {
        let name = case["name"].as_str().expect("a case has a name");
        let (_tmp, conn) = store_of(&case);
        let summary = match usage_summary(&conn, &query_of(&case["query"])) {
            Ok(summary) => summary,
            Err(failure) => panic!("{name}: the summary is refused with {failure:?}"),
        };
        let actual = serde_json::to_value(&summary).expect("the summary serialises");
        let mut found = Vec::new();
        differences(
            "pullRequests",
            &case["answer"]["pullRequests"],
            &actual["pullRequests"],
            &mut found,
        );
        found.truncate(20);
        assert!(
            found.is_empty(),
            "{name}: pull requests differ from the JavaScript answer:\n{}",
            found.join("\n")
        );
    }
}

#[test]
fn work_item_tallies_match_the_parity_corpus() {
    let cases = corpus();
    assert!(
        cases
            .iter()
            .any(|case| !case["answer"]["workItems"].is_null()),
        "the corpus holds work item cases"
    );
    for case in cases {
        let name = case["name"].as_str().expect("a case has a name");
        let (_tmp, conn) = store_of(&case);
        let summary = match usage_summary(&conn, &query_of(&case["query"])) {
            Ok(summary) => summary,
            Err(failure) => panic!("{name}: the summary is refused with {failure:?}"),
        };
        let actual = serde_json::to_value(&summary).expect("the summary serialises");
        let mut found = Vec::new();
        differences(
            "workItems",
            &case["answer"]["workItems"],
            &actual["workItems"],
            &mut found,
        );
        found.truncate(20);
        assert!(
            found.is_empty(),
            "{name}: work items differ from the JavaScript answer:\n{}",
            found.join("\n")
        );
    }
}

// The usage-tab-delivery case: D0 2026-09-08 holds Turns before the range 2026-09-09 to 2026-09-11.
fn tab_delivery() -> (UsageSummary, UsageQuery) {
    let delivery = case("usage-tab-delivery");
    let (_tmp, conn) = store_of(&delivery);
    let query = query_of(&delivery["query"]);
    let summary = usage_summary(&conn, &query).expect("the case is summarised");
    (summary, query)
}

// Input, cache read, the three cache writes and output, as a tally serialises them.
fn processed(tally: &Value) -> f64 {
    let tokens = &tally["tokens"];
    [
        "input",
        "cacheRead",
        "cacheWrite5m",
        "cacheWrite1h",
        "cacheWrite",
        "output",
    ]
    .iter()
    .map(|field| tokens[field].as_f64().expect("a token count is a number"))
    .sum()
}

// The paths where `actual` differs from `expected`, numbers compared as `differences` compares them.
fn differences_of(expected: &Value, actual: &Value) -> Vec<String> {
    let mut found = Vec::new();
    differences("", expected, actual, &mut found);
    found
}

// Each day's turns, processed tokens and priced cost equal the sums over its dailyByTool entries, compared exactly.
fn assert_days_reconcile(actual: &Value, entries: &[Value]) {
    for day in actual["figures"]["days"]
        .as_array()
        .expect("the range has days")
    {
        let date = day[0].as_str().expect("a day is a date");
        let tally = &day[1];
        let sum = |field: &str| -> f64 {
            entries
                .iter()
                .filter(|entry| entry["day"] == date)
                .map(|entry| entry[field].as_f64().expect("an entry's count is a number"))
                .sum()
        };
        assert_eq!(
            sum("turns"),
            tally["turns"].as_f64().expect("turns"),
            "{date} turns"
        );
        assert_eq!(sum("tokens"), processed(tally), "{date} processed tokens");
        // Costs reconcile in whole nanodollars: no sum of doubles need equal the day's double.
        let nanodollars = |dollars: f64| (dollars * 1e9).round() as i64;
        let tools_nanodollars: i64 = entries
            .iter()
            .filter(|entry| entry["day"] == date)
            .map(|entry| nanodollars(entry["cost"].as_f64().expect("an entry's cost is a number")))
            .sum();
        assert_eq!(
            tools_nanodollars,
            nanodollars(tally["cost"].as_f64().expect("cost")),
            "{date} priced cost"
        );
        let day_cost = tally["cost"].as_f64().expect("cost");
        assert_eq!(
            nanodollars(day_cost) as f64 / 1e9,
            day_cost,
            "{date} day cost is whole nanodollars"
        );
        for entry in entries.iter().filter(|entry| entry["day"] == date) {
            let cost = entry["cost"].as_f64().expect("an entry's cost is a number");
            assert_eq!(
                nanodollars(cost) as f64 / 1e9,
                cost,
                "{date} {} cost is whole nanodollars",
                entry["runtime"]
            );
        }
    }
}

#[test]
fn daily_by_tool_reconciles_with_days_on_the_selected_period_only() {
    let (summary, _) = tab_delivery();
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    assert!(
        actual.get("dailyByTool").is_some(),
        "the summary holds dailyByTool"
    );
    let entries = actual["dailyByTool"]
        .as_array()
        .expect("dailyByTool is an array");
    let entry_days: BTreeSet<&str> = entries
        .iter()
        .map(|entry| entry["day"].as_str().expect("a day is a date"))
        .collect();
    // D0's pr11-claude-d0 and pr11-codex-d0 lines fall in the baseline, so no 2026-09-08 entry.
    assert_eq!(
        entry_days,
        BTreeSet::from(["2026-09-09", "2026-09-10", "2026-09-11"])
    );
    assert_days_reconcile(&actual, entries);
    // The agy-unpriced line: one Antigravity Turn on 2026-09-09 whose model gemini-unknown-1 has no price.
    let antigravity = entries
        .iter()
        .find(|entry| entry["day"] == "2026-09-09" && entry["runtime"] == "antigravity")
        .expect("2026-09-09 holds an antigravity entry");
    assert_eq!(antigravity["costComplete"], json!(false));
    // Every entry, in day then runtime order, from the in-range lines. claude-opus-5 output costs $25 and gpt-5.6-sol output
    // (from 2026-08-21) $20 per million tokens; every input and cache count in range is 0 except agy-unpriced's input.
    let expected = json!([
        // agy-unpriced: input 1,000 + output 500; gemini-unknown-1 has no price.
        {"day": "2026-09-09", "runtime": "antigravity", "turns": 1, "tokens": 1500, "cost": 0.0, "costComplete": false},
        // pr12-claude 80,000 + pr11-claude-d1 40,000 output: $2.00 + $1.00.
        {"day": "2026-09-09", "runtime": "claude-code", "turns": 2, "tokens": 120000, "cost": 3.0, "costComplete": true},
        // pr12-codex 100,000 output: $2.00.
        {"day": "2026-09-09", "runtime": "codex", "turns": 1, "tokens": 100000, "cost": 2.0, "costComplete": true},
        // no-pr 10,000 + default-branch 10,000 output: $0.25 + $0.25.
        {"day": "2026-09-10", "runtime": "claude-code", "turns": 2, "tokens": 20000, "cost": 0.5, "costComplete": true},
        // pr13-codex-unpriced 300 output; gpt-reserve has no price.
        {"day": "2026-09-10", "runtime": "codex", "turns": 1, "tokens": 300, "cost": 0.0, "costComplete": false},
        // after-merge 5,000 output: $0.10.
        {"day": "2026-09-11", "runtime": "codex", "turns": 1, "tokens": 5000, "cost": 0.1, "costComplete": true},
    ]);
    let found = differences_of(&expected, &actual["dailyByTool"]);
    assert!(
        found.is_empty(),
        "dailyByTool differs:\n{}",
        found.join("\n")
    );
    // daily-cost-mixed-tools: $1.075 on one day from Claude Code $1.0075 and Codex $0.0675, whose float sums differ in the last digit.
    let mixed = case("daily-cost-mixed-tools");
    let (_tmp, conn) = store_of(&mixed);
    let summary = usage_summary(&conn, &query_of(&mixed["query"])).expect("the case is summarised");
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    assert_days_reconcile(
        &actual,
        actual["dailyByTool"]
            .as_array()
            .expect("dailyByTool is an array"),
    );
}

#[test]
fn session_turns_count_every_session_before_the_limit() {
    let (summary, _) = tab_delivery();
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    assert!(
        actual.get("sessionTurns").is_some(),
        "the summary holds sessionTurns"
    );
    // In range, session ...001 holds agy-unpriced, ...002 pr13-codex-unpriced and after-merge, and ...005 pr12-claude,
    // pr12-codex, pr11-claude-d1, no-pr and default-branch; sessionLimit 1 ranks only ...005.
    let found = differences_of(&json!([[1, 1], [2, 1], [5, 1]]), &actual["sessionTurns"]);
    assert!(
        found.is_empty(),
        "sessionTurns differs:\n{}",
        found.join("\n")
    );
}

// A store's answer to `query` as the wire carries it, with the Turns it tallied by day and tool and
// the sessions it counted into the Turn distribution.
fn answer_and_work(conn: &Connection, query: &UsageQuery) -> (Value, (usize, usize)) {
    DAY_TOOL_TURNS.set(0);
    DISTRIBUTED_SESSIONS.set(0);
    let summary = usage_summary(conn, query);
    let work = (DAY_TOOL_TURNS.get(), DISTRIBUTED_SESSIONS.get());
    let summary = summary.expect("the case is summarised");
    let answer = serde_json::to_value(summary.wire(query)).expect("the summary serialises");
    (answer, work)
}

#[test]
fn only_the_selected_period_builds_the_breakdowns() {
    // The Turns and sessions of each case's selection alone: usage-tab-delivery also has a
    // baseline, compare-custom a baseline and a comparison, and cost-day-sessions a Cost trend day.
    let mismatches: Vec<String> = [
        ("usage-tab-delivery", (8, 3)),
        ("compare-custom", (5, 5)),
        ("cost-day-sessions", (7, 6)),
    ]
    .into_iter()
    .filter_map(|(name, selected)| {
        let case = case(name);
        let (_tmp, conn) = store_of(&case);
        let (_, work) = answer_and_work(&conn, &query_of(&case["query"]));
        (work != selected)
            .then(|| format!("{name}: (Turns, sessions) expected {selected:?}, counted {work:?}"))
    })
    .collect();
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

// The case holds 3 Turns on 2026-10-05 in 2 sessions. 2021-10-02 to that day is 1,830 days
// inclusive and 2021-10-01 to it is 1,831.
#[test]
fn per_tool_days_are_built_only_within_the_day_limit() {
    let mixed = case("daily-cost-mixed-tools");
    let (_tmp, conn) = store_of(&mixed);
    let from = |from: &str| {
        let mut query = mixed["query"].clone();
        query["range"] = json!({"kind": "between", "from": from, "to": "2026-10-05"});
        answer_and_work(&conn, &query_of(&query))
    };

    let (answer, (day_tool_turns, _)) = from("2021-10-02");
    assert_eq!(answer["figures"]["dayCount"], json!(1830));
    assert_eq!(
        answer["dailyByTool"]
            .as_array()
            .expect("dailyByTool is an array")
            .len(),
        2
    );
    assert_eq!(
        day_tool_turns, 3,
        "Turns tallied by day and tool at 1,830 days"
    );

    let (answer, (day_tool_turns, _)) = from("2021-10-01");
    assert_eq!(answer["figures"]["dayCount"], json!(1831));
    assert_eq!(answer.get("dailyByTool"), Some(&Value::Null));
    assert_eq!(answer["sessionTurns"], json!([[1, 1], [2, 1]]));
    assert_eq!(
        day_tool_turns, 0,
        "Turns tallied by day and tool at 1,831 days"
    );
}

#[test]
fn other_unlinked_flows_send_their_reasons_on_the_wire() {
    let (summary, query) = tab_delivery();
    let wire = serde_json::to_value(summary.wire(&query)).expect("the wire serialises");
    let flows = wire["pullRequests"]["scoped"]["flows"]
        .as_array()
        .expect("the case's flows are on the wire");
    let mut codex_reasons = None;
    for flow in flows {
        let runtime = flow[0].as_str().expect("a flow names its runtime");
        for outcome in flow[1].as_array().expect("a runtime has outcomes") {
            let name = outcome[0].as_str().expect("an outcome is named");
            let reasons = outcome[1].get("reasons");
            match (runtime, name) {
                ("codex", "other-unlinked") => codex_reasons = Some(reasons),
                (_, "other-unlinked") => {}
                _ => assert!(reasons.is_none(), "{runtime} {name} sends no reasons"),
            }
        }
    }
    let codex_reasons = codex_reasons.expect("codex has an other-unlinked flow");
    assert!(
        codex_reasons.is_some(),
        "the codex other-unlinked flow sends its reasons"
    );
    // The after-merge line: codex on job/12 after #12 merged, output 5,000 and every other count 0 or null.
    let found = differences_of(
        &json!([{"reason": "Recorded after PR closed", "turns": 1, "tokens": 5000}]),
        codex_reasons.expect("checked above"),
    );
    assert!(
        found.is_empty(),
        "codex reasons differ:\n{}",
        found.join("\n")
    );
}

// Pull request #42 is merged inside the range and its branch holds a turn from 2026-09-01, before
// the 2026-09-11 window, so only the cohort read reaches that turn.
#[test]
fn a_damaged_pre_window_turn_on_a_cohort_branch_refuses_the_summary() {
    let merged = case("pull-requests-merged");
    let query = query_of(&merged["query"]);
    let (_tmp, conn) = store_of(&merged);
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'before'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-01 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

// Pull request #42 on `job/6` is merged inside the range and its branch holds the turn `before` from
// 2026-09-01, outside the window's prefilter, so only a cohort read of `job/6` reaches it. The
// selection keeps only `job/7`, which opens no such read, so validation never reads that turn.
#[test]
fn a_damaged_pre_window_turn_on_a_branch_the_selection_excludes_is_never_read() {
    let merged = case("pull-requests-merged");
    let mut query = merged["query"].clone();
    query["branch"] = json!({"kind": "value", "value": "job/7"});
    let query = query_of(&query);
    let (_tmp, conn) = store_of(&merged);
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'before'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-01 turn");
    assert_eq!(refusal(&conn, &query), None);
}

// No referenced work item is in the cohort, and `j1312c` lies before the window's prefilter, so only an
// unconditional lifetime read would reach it.
#[test]
fn an_empty_cohort_reads_no_history_outside_the_window() {
    let work_items = case("work-items-7d");
    let query = query_of(&work_items["query"]);
    let (_tmp, conn) = store_of(&work_items);
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET input_tokens = -1 WHERE turn_id = 'j1312c'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-08-01 turn");
    assert_eq!(refusal(&conn, &query), None);
}

// Item #1312 is in the cohort and `j1312c` (2026-08-01, `job/1312`) is its only pre-window turn, so the
// lifetime read alone reaches it. The fixture holds no other pre-window turn, so `n2` (`job/9999`, same
// repository) and `o2` (another repository) are moved to 2026-08-02, before the window's prefilter
// start of 2026-08-14, to stand for history on another branch and in another repository.
#[test]
fn a_lifetime_work_item_read_stays_inside_the_selected_repository_and_branch() {
    const REPOSITORY: &str = "github.com/flowgauge-labs/flow-metrics-dashboard";
    const ITEM: &str = "flowgauge-labs/flow-metrics-dashboard#1312";
    let work_items = case("work-items-30d");
    let selection = |branch: Option<&str>| {
        let mut query = work_items["query"].clone();
        query["repository"] = json!({"kind": "value", "value": REPOSITORY});
        if let Some(branch) = branch {
            query["branch"] = json!({"kind": "value", "value": branch});
        }
        query_of(&query)
    };
    let moved_before_the_window = |turn_id: &str| {
        let (tmp, conn) = store_of(&work_items);
        let changed = conn
            .execute(
                "UPDATE turns SET timestamp = '2026-08-02T10:00:00.000Z' WHERE turn_id = ?1",
                [turn_id],
            )
            .unwrap();
        assert_eq!(changed, 1, "the store holds {turn_id}");
        (tmp, conn)
    };
    let damage = |conn: &Connection, turn_id: &str| {
        let changed = conn
            .execute(
                "UPDATE turns SET input_tokens = -1 WHERE turn_id = ?1",
                [turn_id],
            )
            .unwrap();
        assert_eq!(changed, 1, "the store holds {turn_id}");
    };
    let tally_of = |conn: &Connection, query: &UsageQuery| {
        let summary = usage_summary(conn, query).expect("the summary is not refused");
        let actual = serde_json::to_value(&summary).expect("the summary serialises");
        let tally = actual["workItems"]["perItem"]
            .as_array()
            .expect("perItem is an array")
            .iter()
            .find(|entry| entry[0] == ITEM)
            .map(|entry| entry[1].clone())
            .unwrap_or_else(|| panic!("the work items show {ITEM}"));
        assert!(
            tally["turns"].as_u64().unwrap() > 0,
            "the cohort item has a lifetime tally"
        );
        tally
    };

    // (a) The selected branch's pre-window turn is read.
    let on_branch = selection(Some("job/1312"));
    let (_tmp, conn) = store_of(&work_items);
    tally_of(&conn, &on_branch);
    damage(&conn, "j1312c");
    assert_eq!(
        refusal(&conn, &on_branch),
        Some(UsageFailure::UsageStoreCorrupt)
    );

    // (b) Another branch of the selected repository is not read.
    let (_tmp, undamaged) = moved_before_the_window("n2");
    let expected = tally_of(&undamaged, &on_branch);
    let (_tmp, conn) = moved_before_the_window("n2");
    damage(&conn, "n2");
    assert_eq!(tally_of(&conn, &on_branch), expected);

    // (c) Another repository is not read when the selection names only the repository.
    let repository_only = selection(None);
    let (_tmp, undamaged) = moved_before_the_window("o2");
    let expected = tally_of(&undamaged, &repository_only);
    let (_tmp, conn) = moved_before_the_window("o2");
    damage(&conn, "o2");
    assert_eq!(tally_of(&conn, &repository_only), expected);
}

// The page refuses a store holding an exported line longer than USAGE_LINE_MAX_BYTES, newline
// excluded, and accepts one of exactly that length.
#[test]
fn a_turn_longer_than_the_page_reads_refuses_the_summary() {
    let (_tmp, conn, query) = week_of_basic();
    let exported_length = || {
        let mut exported = Vec::new();
        write_usage_jsonl(&conn, &mut exported).expect("the store exports");
        let text = String::from_utf8(exported).expect("the export is UTF-8");
        let mut lines = text
            .lines()
            .filter(|line| line.contains("\"turnId\":\"req_opus5_priced\""));
        let line = lines.next().expect("the export holds the 2026-09-10 turn");
        assert_eq!(lines.next(), None, "the export holds that turn once");
        line.len()
    };
    let set_length = |target: usize| {
        let padding = target - exported_length();
        let changed = conn
            .execute(
                "UPDATE turns SET working_directory = working_directory || ?1 \
                 WHERE turn_id = 'req_opus5_priced'",
                [&"a".repeat(padding)],
            )
            .unwrap();
        assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
        assert_eq!(exported_length(), target);
    };
    set_length(USAGE_LINE_MAX_BYTES);
    assert_eq!(refusal(&conn, &query), None);
    set_length(USAGE_LINE_MAX_BYTES + 1);
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

// `Day` accepts dates to 9999-12-31, and the window scan widens its last day by three days.
#[test]
fn a_window_ending_in_the_last_days_of_9999_reads_its_turns() {
    let basic = case("basic-30d");
    let (_tmp, conn) = store_of(&basic);
    conn.execute("DELETE FROM turns WHERE turn_id != 'req_opus5_priced'", [])
        .unwrap();
    let changed = conn
        .execute(
            "UPDATE turns SET timestamp = '9999-12-28T12:00:00.000Z' \
             WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the one turn");
    for to in ["9999-12-29", "9999-12-30", "9999-12-31"] {
        let mut query = basic["query"].clone();
        query["range"] = json!({"kind": "between", "from": "9999-12-28", "to": to});
        query["today"] = json!(to);
        let summary = usage_summary(&conn, &query_of(&query))
            .unwrap_or_else(|failure| panic!("{to}: the summary is refused with {failure:?}"));
        let actual = serde_json::to_value(&summary).expect("the summary serialises");
        let total = &actual["figures"]["total"];
        assert_eq!(total["turns"], 1, "{to}: the window counts its turn");
        assert_eq!(
            total["tokens"]["input"].as_f64(),
            Some(1000.0),
            "{to}: and its tokens"
        );
    }
}

fn empty_store() -> (TempDir, Connection) {
    let tmp = TempDir::new("extent");
    let mut conn = create_store(&tmp.home()).expect("the store is created");
    save(
        &mut conn,
        &StoreUpdate {
            display_name: None,
            rows: &[],
            allowance: &BTreeSet::new(),
            transcripts: &BTreeMap::new(),
            last_run: 0,
        },
    )
    .expect("the empty store is saved");
    (tmp, conn)
}

fn set_display_name(conn: &Connection, name: &str) {
    conn.execute(
        "INSERT OR REPLACE INTO meta VALUES ('display_name', ?1)",
        [name],
    )
    .unwrap();
}

fn insert_turn(
    conn: &Connection,
    runtime: &str,
    turn_id: &str,
    timestamp: &str,
    repository: Option<&str>,
) {
    let rule = if repository.is_some() {
        "remote"
    } else {
        "unattributed"
    };
    conn.execute(
        "INSERT INTO turns (kind, runtime, turn_id, session_id, timestamp, model, input_tokens, \
         output_tokens, thread, working_directory, repository, repository_rule) \
         VALUES ('turn', ?1, ?2, 's', ?3, 'm', 1, 1, 'main', '/w', ?4, ?5)",
        params![runtime, turn_id, timestamp, repository, rule],
    )
    .unwrap();
}

fn insert_reading(conn: &Connection, timestamp: &str) {
    conn.execute(
        "INSERT INTO allowance_readings VALUES (?1, 10.0, NULL)",
        [timestamp],
    )
    .unwrap();
}

fn extent_of(conn: &Connection) -> Value {
    serde_json::to_value(usage_extent(conn).expect("the extent is read")).unwrap()
}

// Epoch milliseconds by hand: 2026-09-01T00:00:00Z is day 20697 (56 years from 1970 with 14 leap
// days gives day 20454 for 2026-01-01, plus 243 days to 1 September), so 1,788,220,800,000.
#[test]
fn extent_answers_bounds_options_and_counts_of_the_store() {
    let (_tmp, conn) = empty_store();
    set_display_name(&conn, "");
    insert_turn(
        &conn,
        "claude-code",
        "t1",
        "2026-09-10T10:00:00.000Z",
        Some("github.com/acme/app"),
    );
    insert_turn(
        &conn,
        "claude-code",
        "t2",
        "2026-09-12T08:30:00.000Z",
        Some("github.com/acme/web"),
    );
    insert_turn(&conn, "codex", "t3", "2026-09-11T00:00:00.000Z", None);
    insert_reading(&conn, "2026-09-09T12:00:00Z");
    insert_reading(&conn, "2026-09-13T12:00:00Z");
    insert_reading(&conn, "2026-09-11T12:00:00Z");
    assert_eq!(
        extent_of(&conn),
        json!({
            "displayName": null,
            "turns": 3,
            "allowanceByRuntime": [["codex", 3]],
            // 2026-09-10T10:00Z is 9 days 10 hours after the base.
            "firstMs": 1_789_034_400_000_i64,
            // 2026-09-12T08:30Z is 11 days 8.5 hours after the base.
            "lastMs": 1_789_201_800_000_i64,
            // 2026-09-09T12:00Z is 8 days 12 hours after the base.
            "allowanceFirstMs": 1_788_955_200_000_i64,
            // 2026-09-13T12:00Z is 12 days 12 hours after the base.
            "allowanceLastMs": 1_789_300_800_000_i64,
            "runtimes": ["claude-code", "codex"],
            "repositories": ["github.com/acme/app", "github.com/acme/web"],
            "unattributedRepository": true,
        })
    );
}

// 2026-09-02T01:00:00+14:00 is 2026-09-01T11:00:00Z, one hour before 2026-09-01T12:00:00Z though
// its text sorts after. Hand-derived: base 1,788,220,800,000 plus 11 hours (39,600,000 ms) is
// 1,788,260,400,000, and plus 12 hours (43,200,000 ms) is 1,788,264,000,000.
#[test]
fn extent_first_instant_is_exact_across_stored_offsets() {
    let (_tmp, conn) = empty_store();
    set_display_name(&conn, "Test Person");
    insert_turn(
        &conn,
        "claude-code",
        "noon",
        "2026-09-01T12:00:00Z",
        Some("github.com/acme/app"),
    );
    insert_turn(
        &conn,
        "claude-code",
        "ahead",
        "2026-09-02T01:00:00+14:00",
        Some("github.com/acme/app"),
    );
    let extent = extent_of(&conn);
    assert_eq!(extent["displayName"], "Test Person");
    assert_eq!(extent["firstMs"], 1_788_260_400_000_i64);
    assert_eq!(extent["lastMs"], 1_788_264_000_000_i64);
}

#[test]
fn a_pre_1970_turn_or_allowance_endpoint_refuses_the_extent() {
    // 1970-01-01T05:00:00+09:00 is 1969-12-31T20:00:00Z.
    let (_tmp, conn) = empty_store();
    insert_turn(
        &conn,
        "claude-code",
        "t1",
        "2026-09-10T10:00:00.000Z",
        Some("github.com/acme/app"),
    );
    insert_turn(
        &conn,
        "claude-code",
        "old",
        "1970-01-01T05:00:00+09:00",
        Some("github.com/acme/app"),
    );
    assert_eq!(
        usage_extent(&conn).err(),
        Some(UsageFailure::UsageStoreCorrupt)
    );

    let (_tmp, conn) = empty_store();
    insert_turn(
        &conn,
        "claude-code",
        "t1",
        "2026-09-10T10:00:00.000Z",
        Some("github.com/acme/app"),
    );
    insert_reading(&conn, "2026-09-10T12:00:00Z");
    insert_reading(&conn, "1969-12-31T23:59:59Z");
    assert_eq!(
        usage_extent(&conn).err(),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

#[test]
fn an_empty_store_answers_an_empty_extent() {
    let (_tmp, conn) = empty_store();
    assert_eq!(
        extent_of(&conn),
        json!({
            "displayName": null,
            "turns": 0,
            "allowanceByRuntime": [],
            "firstMs": null,
            "lastMs": null,
            "allowanceFirstMs": null,
            "allowanceLastMs": null,
            "runtimes": [],
            "repositories": [],
            "unattributedRepository": false,
        })
    );
}

#[test]
fn a_cost_without_an_exact_amount_adds_its_dollars_and_has_no_exact_total() {
    let mut cost = Cost::default();
    cost.add(Some(1_000_000_000), 1.0);
    cost.add(None, 0.25);

    assert_eq!(cost.dollars(), 1.25);
    assert_eq!(cost.exact(), None);
}

// The basic case's query over All time.
fn all_of_basic() -> UsageQuery {
    let mut query = case("basic-30d")["query"].clone();
    query["range"] = json!({"kind": "all"});
    query_of(&query)
}

// In 64-bit floating point, taking the counts in time order, 9007199254740991 + 2 rounds to
// 9007199254740992, and + 2 is 9007199254740994. Adding 2 + 2 first gives 9007199254740996.
#[test]
fn totals_past_two_to_the_53_add_in_store_order() {
    let (_tmp, conn) = empty_store();
    for (turn_id, timestamp, input) in [
        (
            "year-before",
            "2025-09-10T10:00:00.000Z",
            9_007_199_254_740_991_i64,
        ),
        ("first", "2026-09-10T10:00:00.000Z", 2),
        ("second", "2026-09-10T10:00:01.000Z", 2),
    ] {
        insert_turn(&conn, "claude-code", turn_id, timestamp, None);
        conn.execute(
            "UPDATE turns SET input_tokens = ?1, output_tokens = 0 WHERE turn_id = ?2",
            params![input, turn_id],
        )
        .unwrap();
    }
    let summary = usage_summary(&conn, &all_of_basic()).expect("the store is summarised");
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    let figures = &actual["figures"];
    assert_eq!(
        figures["total"]["tokens"]["input"].as_f64(),
        Some(9_007_199_254_740_994.0)
    );
    assert_eq!(
        figures["tokensProcessed"].as_f64(),
        Some(9_007_199_254_740_994.0)
    );
}

// In text order the stored timestamps name 2026-09-02T08:00Z (20:00 at -12:00), 2026-09-01T22:00Z,
// 2026-09-02T00:00Z and 2026-09-01T11:00Z (01:00 at +14:00), so the first is a later instant than
// the last. The four Turns' inputs sum to 1 + 10 + 100 + 1000 = 1111, and the models are listed in
// the order their Turns are read, which is text order.
#[test]
fn turns_whose_offsets_reverse_their_text_order_are_each_counted_once() {
    let (_tmp, conn) = empty_store();
    for (model, timestamp, input) in [
        ("delta", "2026-09-01T20:00:00-12:00", 1),
        ("charlie", "2026-09-01T22:00:00Z", 10),
        ("bravo", "2026-09-02T00:00:00Z", 100),
        ("alpha", "2026-09-02T01:00:00+14:00", 1000),
    ] {
        insert_turn(&conn, "claude-code", model, timestamp, None);
        conn.execute(
            "UPDATE turns SET model = turn_id, input_tokens = ?1 WHERE turn_id = ?2",
            params![input, model],
        )
        .unwrap();
    }
    let summary = usage_summary(&conn, &all_of_basic()).expect("the store is summarised");
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    let figures = &actual["figures"];
    assert_eq!(figures["total"]["turns"], 4);
    assert_eq!(figures["total"]["tokens"]["input"].as_f64(), Some(1111.0));
    let models: Vec<&str> = figures["byModel"]
        .as_array()
        .expect("byModel is an array")
        .iter()
        .map(|entry| entry[0].as_str().expect("a group names its model"))
        .collect();
    assert_eq!(models, ["delta", "charlie", "bravo", "alpha"]);
}

#[test]
fn a_timestamp_that_is_not_utf8_refuses_an_all_summary() {
    let query = all_of_basic();
    let (_tmp, conn) = store_of(&case("basic-30d"));
    assert_eq!(refusal(&conn, &query), None);
    let changed = conn
        .execute(
            "UPDATE turns SET timestamp = CAST(x'ff' AS TEXT) WHERE turn_id = 'req_opus5_priced'",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
    assert_eq!(
        refusal(&conn, &query),
        Some(UsageFailure::UsageStoreCorrupt)
    );
}

// Each edit breaks one rule of an otherwise readable Turn.
#[test]
fn each_contradiction_a_stored_turn_can_hold_refuses_the_summary() {
    let contradictions = [
        (
            "a Codex work item on a Claude Code Turn",
            "claude-code",
            "codex_work_item = 'unattributed'",
        ),
        (
            "a malformed Codex work item on a Codex Turn",
            "codex",
            "codex_work_item = 'acme'",
        ),
        (
            "output source telemetry with output recorded on a Codex Turn",
            "codex",
            "output_source = 'telemetry'",
        ),
        ("an unknown thread word", "claude-code", "thread = 'side'"),
    ];
    let (_tmp, conn, query) = week_of_basic();
    conn.execute_batch("PRAGMA ignore_check_constraints = ON")
        .unwrap();
    let (work_item, output_source, thread): (Option<String>, Option<String>, Option<String>) = conn
        .query_row(
            "SELECT codex_work_item, output_source, thread FROM turns \
             WHERE turn_id = 'req_opus5_priced'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    for (name, runtime, edit) in contradictions {
        // The edit before this one is undone by writing back the columns a case changes.
        let changed = conn
            .execute(
                "UPDATE turns SET runtime = ?1, codex_work_item = ?2, output_source = ?3, \
                 thread = ?4 WHERE turn_id = 'req_opus5_priced'",
                params![runtime, work_item, output_source, thread],
            )
            .unwrap();
        assert_eq!(changed, 1, "the store holds the 2026-09-10 turn");
        assert_eq!(refusal(&conn, &query), None, "before {name}");
        conn.execute(
            &format!("UPDATE turns SET {edit} WHERE turn_id = 'req_opus5_priced'"),
            [],
        )
        .unwrap();
        assert_eq!(
            refusal(&conn, &query),
            Some(UsageFailure::UsageStoreCorrupt),
            "{name}"
        );
    }
}

// The parallel engine opens further connections, which would see the new Turn while the caller still
// sees the old store.
#[test]
fn a_save_landing_inside_a_summary_answers_usage_changed() {
    let basic = case("basic-30d");
    let (tmp, conn) = store_of(&basic);
    let snapshot = conn.unchecked_transaction().unwrap();
    let before = stored_revision(&snapshot).unwrap();

    let line = |index: usize| basic["lines"][index].as_str().expect("a line is a string");
    let added = line(2).replace("req_opus5_priced", "req_saved_mid_read");
    let parsed = parse_store(format!("{}\n{added}", line(0)).as_bytes())
        .expect("the lines are a usage file");
    let rows: Vec<UsageRow> = parsed.turns.into_values().collect();
    let mut writer = create_store(&tmp.home()).expect("the store opens again");
    save(
        &mut writer,
        &StoreUpdate {
            display_name: None,
            rows: &rows,
            allowance: &BTreeSet::new(),
            transcripts: &BTreeMap::new(),
            last_run: 0,
        },
    )
    .expect("the new turn is saved");
    assert!(
        stored_revision(&writer).unwrap() > before,
        "the save landed"
    );

    assert_eq!(
        refusal(&snapshot, &all_of_basic()),
        Some(UsageFailure::UsageChanged)
    );
}

// The clocks are an hour ahead of UTC until 2026-09-10T23:30Z, when they go back from 00:30 on the
// 11th to 23:30 on the 10th. So the Turn at 23:15Z falls at 00:15 on the 11th, and the last Turn, at
// 23:45Z, at 23:45 on the 10th. All runs from the first Turn's day, the 10th, to the last Turn's,
// also the 10th: it counts the inputs 1 and 100 and leaves out the 10. The clocks change at day
// 20706 (2026-09-10) * 86,400 + 84,600 = 1,789,083,000 s.
#[test]
fn a_turn_past_the_last_local_day_is_left_out_of_all() {
    let (_tmp, conn) = empty_store();
    for (turn_id, timestamp, input) in [
        ("first", "2026-09-10T10:00:00.000Z", 1),
        ("past", "2026-09-10T23:15:00.000Z", 10),
        ("last", "2026-09-10T23:45:00.000Z", 100),
    ] {
        insert_turn(&conn, "claude-code", turn_id, timestamp, None);
        conn.execute(
            "UPDATE turns SET input_tokens = ?1 WHERE turn_id = ?2",
            params![input, turn_id],
        )
        .unwrap();
    }
    let mut query = case("basic-30d")["query"].clone();
    query["range"] = json!({"kind": "all"});
    query["zone"] = json!([
        {"fromMs": 0, "offsetMs": 3_600_000},
        {"fromMs": 1_789_083_000_000_u64, "offsetMs": 0}
    ]);
    let summary = usage_summary(&conn, &query_of(&query)).expect("the store is summarised");
    let actual = serde_json::to_value(&summary).expect("the summary serialises");
    let figures = &actual["figures"];
    assert_eq!(figures["total"]["turns"], 2);
    assert_eq!(figures["total"]["tokens"]["input"].as_f64(), Some(101.0));
    let days = figures["days"].as_array().expect("days is an array");
    assert_eq!(days.len(), 1);
    assert_eq!(days[0][0], "2026-09-10");
    assert_eq!(days[0][1]["turns"], 2);
}
