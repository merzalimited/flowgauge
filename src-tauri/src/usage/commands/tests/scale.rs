use super::{default_query_json, page_answer, sizes_printed};

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::Instant;

use crate::test_support::TempDir;
use crate::usage::commands::{extent_measured, summary_measured};
use crate::usage::database::{create_store, save, StoreUpdate, STORE_FILE};
use crate::usage::repositories::RepositoryRule;
use crate::usage::store::USAGE_FILE;
use crate::usage::summary::UsageQuery;
use crate::usage::test_support::stored_revision;
use crate::usage::{
    AllowanceKind, AllowanceRuntime, OutputSource, RowKind, Thread, UsageLocks, UsageRow,
    WeeklyAllowance,
};
use serde_json::{json, Value};

const TURNS: usize = 1_200_000;
const TURNS_PER_DAY: usize = 3_000;
const DAYS: usize = TURNS / TURNS_PER_DAY;
const TURNS_PER_SESSION: usize = 25;
const CHUNK: usize = 120_000;

// The day `day` counts from 2026-12-01, a month at a time. Neither 2027 nor January 2028 has a
// 29 February.
fn date(day: usize) -> String {
    const MONTHS: [(u32, u32, usize); 14] = [
        (2026, 12, 31),
        (2027, 1, 31),
        (2027, 2, 28),
        (2027, 3, 31),
        (2027, 4, 30),
        (2027, 5, 31),
        (2027, 6, 30),
        (2027, 7, 31),
        (2027, 8, 31),
        (2027, 9, 30),
        (2027, 10, 31),
        (2027, 11, 30),
        (2027, 12, 31),
        (2028, 1, 31),
    ];
    let mut left = day;
    for (year, month, length) in MONTHS {
        if left < length {
            return format!("{year}-{month:02}-{:02}", left + 1);
        }
        left -= length;
    }
    unreachable!("day {day} is past January 2028")
}

fn session_id(session: usize) -> String {
    format!("{session:08}-0000-4000-8000-{session:012}")
}

// Turn `i`: 3,000 a day for 400 days from 2026-12-01, each 28 seconds after the last of its day,
// and 25 to a session, so 120 sessions a day and 48,000 in all. Sessions take the runtimes in
// turn, 12 repositories and 2,000 branches.
fn turn(i: usize) -> UsageRow {
    const RUNTIMES: [(&str, &str); 3] = [
        ("claude-code", "claude-opus-5"),
        ("codex", "gpt-5.5"),
        ("antigravity", "gemini-4-neon-high"),
    ];
    let session = i / TURNS_PER_SESSION;
    let (runtime, model) = RUNTIMES[session % 3];
    let seconds = i % TURNS_PER_DAY * 28;
    // Claude Code reports the cache-write TTL split; the other runtimes do not.
    let ttl_split = (runtime == "claude-code").then_some(0);
    // Day 340, the baseline's first day, takes one more input token a Turn so the baseline total
    // differs from the window's.
    UsageRow {
        kind: RowKind::Turn,
        runtime: runtime.to_string(),
        turn_id: format!("turn-{i}"),
        session_id: session_id(session),
        timestamp: format!(
            "{}T{:02}:{:02}:{:02}.000Z",
            date(i / TURNS_PER_DAY),
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        ),
        model: model.to_string(),
        input_tokens: 1000 + (i % 1000) as u64 + u64::from(i / TURNS_PER_DAY == 340),
        output_tokens: 200 + (i % 10) as u64,
        output_recorded: Some(true),
        output_source: Some(OutputSource::Transcript),
        cache_read_tokens: Some(5000),
        cache_write_5m_tokens: ttl_split,
        cache_write_1h_tokens: ttl_split,
        cache_write_tokens: None,
        thinking_tokens: None,
        thread: Thread::Main,
        agent_type: None,
        working_directory: format!("/work/repository-{:02}", session % 12),
        branch: Some(format!("feature/b-{:04}", session % 2000)),
        repository: Some(format!("github.com/acme/repository-{:02}", session % 12)),
        repository_rule: RepositoryRule::Remote,
        start_type: None,
        codex_work_item: None,
    }
}

// One Codex allowance reading a day, at noon, whose percent is the day's number mod 100.
fn allowance() -> BTreeSet<WeeklyAllowance> {
    (0..DAYS)
        .map(|day| WeeklyAllowance {
            kind: AllowanceKind::WeeklyAllowance,
            runtime: AllowanceRuntime::Codex,
            timestamp: format!("{}T12:00:00Z", date(day)),
            used_percent: (day % 100) as f64,
            resets_at_seconds: None,
        })
        .collect()
}

// A store saved on disk with the 1,200,000 Turns, ten chunks through the production `save` so the
// rows are never all in memory at once. Answers the usage file's path.
fn scale_store() -> (TempDir, PathBuf) {
    let tmp = TempDir::new("usage-scale");
    let mut conn = create_store(&tmp.home()).expect("the store is created");
    let readings = allowance();
    let none = BTreeSet::new();
    for first in (0..TURNS).step_by(CHUNK) {
        let rows: Vec<UsageRow> = (first..first + CHUNK).map(turn).collect();
        save(
            &mut conn,
            &StoreUpdate {
                display_name: None,
                rows: &rows,
                allowance: if first == 0 { &readings } else { &none },
                transcripts: &BTreeMap::new(),
                last_run: 0,
            },
        )
        .expect("the store is saved");
    }
    let file = tmp.home().join(USAGE_FILE);
    (tmp, file)
}

// The page's default selection over `range` and its `baseline`, on the store's last day.
fn selection_json(range: Value, baseline: Value) -> Value {
    let mut query = default_query_json(json!(20));
    query["range"] = range;
    query["baseline"] = baseline;
    query["today"] = json!("2028-01-04");
    query
}

fn between(from: &str, to: &str) -> Value {
    json!({ "kind": "between", "from": from, "to": to })
}

// The window is the last 30 days of the store, the 30 days before them the baseline.
fn scale_query_json() -> Value {
    selection_json(
        between("2027-12-06", "2028-01-04"),
        between("2027-11-06", "2027-12-05"),
    )
}

// All time, which the page compares with no baseline.
fn all_query_json() -> Value {
    selection_json(json!({ "kind": "all" }), Value::Null)
}

// `query` with a connected board of 500 delivered cohort items, none of which a Turn names.
fn with_board(mut query: Value) -> Value {
    const REPOSITORY: &str = "github.com/acme/repository-00";
    query["workItems"] = json!({
        "source": "github",
        "startType": null,
        "items": (0..500)
            .map(|i| json!({ "key": format!("item-{i}"), "delivered": true, "inCohort": true }))
            .collect::<Vec<_>>(),
        "refs": (0..500)
            .map(|i| json!([format!("{REPOSITORY}#{i}"), i]))
            .collect::<Vec<_>>(),
        "parents": [],
        "projectRepositories": [REPOSITORY],
    });
    query
}

// Makes `call` five times, printing each one's milliseconds, since the first is the coldest, and
// answers the last. No time is asserted.
fn timed(label: &str, mut call: impl FnMut() -> String) -> String {
    let mut answer = String::new();
    let millis: Vec<u128> = (0..5)
        .map(|_| {
            let started = Instant::now();
            answer = call();
            started.elapsed().as_millis()
        })
        .collect();
    println!("{label}: {millis:?} ms");
    answer
}

fn query_of(json: Value) -> UsageQuery {
    serde_json::from_value(json).expect("the query deserialises")
}

// The initial open of a 1,200,000-Turn store: the extent and then the summary at the page's
// default selection answer under one megabyte with exact figures, All is exact too, and the lists
// continue to their totals a page at a time. Every expectation is the generator's arithmetic, worked
// out in comments; cost is not asserted, which the parity and price tests own. The store's size and
// the time of each range, with and without a loaded board, are printed. Run explicitly with
// `--ignored --nocapture`.
#[test]
#[ignore = "1.2M-Turn scale test: slow, run it explicitly"]
fn a_store_of_1_2_million_turns_opens_under_one_megabyte_with_exact_figures_and_pages() {
    let (_tmp, file) = scale_store();
    let locks = UsageLocks::default();
    let last_read = Mutex::new(None);
    let revision = stored_revision(&file);
    let store = file.with_file_name(STORE_FILE);
    let wal = file.with_file_name(format!("{STORE_FILE}-wal"));
    let wal_bytes = if wal.exists() {
        std::fs::metadata(&wal).unwrap().len()
    } else {
        0
    };
    println!(
        "store: {} bytes, {wal_bytes} of them the write-ahead log",
        std::fs::metadata(&store).unwrap().len() + wal_bytes
    );
    let summarise = |label: &str, query: &UsageQuery, open: Option<u64>| {
        timed(label, || {
            summary_measured(
                &locks,
                &file,
                query,
                revision,
                open,
                &last_read,
                &AtomicBool::new(false),
            )
            .unwrap()
        })
    };
    let extent = timed("extent", || {
        extent_measured(&locks, &file, Some(1), &last_read).unwrap()
    });
    let week = query_of(selection_json(
        between("2027-12-29", "2028-01-04"),
        between("2027-12-22", "2027-12-28"),
    ));
    summarise("7 days", &week, None);
    let query = query_of(scale_query_json());
    let summary = summarise("30 days", &query, Some(1));
    assert!(
        extent.len() + summary.len() < 1_000_000,
        "the open answered {} + {} bytes",
        extent.len(),
        summary.len()
    );
    assert!(sizes_printed(1, &last_read).ends_with("over_budget=false"));
    let quarter = query_of(selection_json(
        between("2027-10-07", "2028-01-04"),
        between("2027-07-09", "2027-10-06"),
    ));
    summarise("90 days", &quarter, None);
    let all = summarise("All", &query_of(all_query_json()), None);
    let board = query_of(with_board(scale_query_json()));
    let board = summarise("30 days with board", &board, None);
    let all_board = query_of(with_board(all_query_json()));
    let all_board = summarise("All with board", &all_board, None);

    // Day 0 is 2026-12-01 = 1,796,083,200 s (20,788 days after the epoch); the last Turn is day 399
    // (2028-01-04) at (2,999 * 28) s = 83,972 s into it, so 1,796,083,200 + 399 * 86,400 + 83,972.
    // The first reading is day 0 at noon, 43,200 s in; the last is day 399 at noon. The store is
    // saved in 1,200,000 / 120,000 = 10 chunks of new Turns, a revision each.
    let extent: Value = serde_json::from_str(&extent).unwrap();
    assert_eq!(
        extent,
        json!({
            "revision": 10,
            "displayName": null,
            "turns": 1_200_000,
            "allowanceByRuntime": [["codex", 400]],
            "firstMs": 1_796_083_200_000_i64,
            "lastMs": 1_830_640_772_000_i64,
            "allowanceFirstMs": 1_796_126_400_000_i64,
            "allowanceLastMs": 1_830_600_000_000_i64,
            "runtimes": ["antigravity", "claude-code", "codex"],
            "repositories": (0..12)
                .map(|r| format!("github.com/acme/repository-{r:02}"))
                .collect::<Vec<_>>(),
            "unattributedRepository": false,
        })
    );

    // The window is days 370..=399, Turns 1,110,000..1,200,000: 90,000 Turns in 3,600 sessions
    // over 12 repositories. The input counts 1000 + i % 1000 hold 90 whole cycles of 499,500, the
    // output counts 200 + i % 10 hold 9,000 cycles of 45. The baseline is Turns 1,020,000..
    // 1,110,000, whole cycles of both, except that its first day, day 340, adds 3,000 input
    // tokens, so 134,958,000.
    let summary: Value = serde_json::from_str(&summary).unwrap();
    let total = &summary["figures"]["total"];
    assert_eq!(total["turns"], 90_000);
    assert_eq!(total["tokens"]["input"].as_f64(), Some(134_955_000.0));
    assert_eq!(total["tokens"]["output"].as_f64(), Some(18_405_000.0));
    assert_eq!(total["tokens"]["cacheRead"].as_f64(), Some(450_000_000.0));
    assert_eq!(total["sessions"], 3_600);
    assert_eq!(total["workingDirectories"], 12);
    let by_repository = summary["figures"]["byRepository"].as_array().unwrap();
    assert_eq!(by_repository.len(), 12);
    for group in by_repository {
        assert_eq!(group[1]["turns"], 7_500, "{group}");
    }
    let days = summary["figures"]["days"].as_array().unwrap();
    assert_eq!(days.len(), 30);
    assert_eq!(days[0][0], "2027-12-06");
    assert_eq!(days[29][0], "2028-01-04");
    for day in days {
        assert_eq!(day[1]["turns"], 3_000, "{day}");
    }
    assert_eq!(summary["figures"]["sessions"]["count"], 3_600);
    assert_eq!(
        summary["figures"]["sessions"]["ranked"]
            .as_array()
            .unwrap()
            .len(),
        20
    );
    let baseline = &summary["baseline"]["total"];
    assert_eq!(baseline["turns"], 90_000);
    assert_eq!(baseline["tokens"]["input"].as_f64(), Some(134_958_000.0));

    // All is every Turn: 1,200 whole input cycles of 1,499,500 and day 340's 3,000 extra tokens make
    // 1,799,403,000; 120,000 output cycles of 2,045 make 245,400,000; 1,200,000 Turns of 5,000 cache
    // reads make 6,000,000,000; 1,200,000 / 25 = 48,000 sessions.
    let all: Value = serde_json::from_str(&all).unwrap();
    let total = &all["figures"]["total"];
    assert_eq!(total["turns"], 1_200_000);
    assert_eq!(total["tokens"]["input"].as_f64(), Some(1_799_403_000.0));
    assert_eq!(total["tokens"]["output"].as_f64(), Some(245_400_000.0));
    assert_eq!(total["tokens"]["cacheRead"].as_f64(), Some(6_000_000_000.0));
    assert_eq!(total["sessions"], 48_000);
    for (answer, turns) in [(board, 90_000), (all_board, 1_200_000)] {
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(answer["figures"]["total"]["turns"], turns);
    }

    // Session s holds Turns 25s..25s+25, so the window's sessions are 44,400..48,000 and take every
    // branch s % 2000, each named feature/b-NNNN.
    let branch = |b: usize| json!(format!("feature/b-{b:04}"));
    let branches = |range: std::ops::Range<usize>| range.map(branch).collect::<Vec<_>>();
    assert_eq!(summary["branches"]["items"], json!(branches(0..100)));
    assert_eq!(summary["branches"]["total"], 2_000);
    assert_eq!(summary["branches"]["pickedHasUsage"], Value::Null);

    let page = |query: &UsageQuery, list: Value, offset: u32| {
        page_answer(&locks, &file, query, list, offset, revision).unwrap()
    };
    let branches_page = |search: &str, offset: u32| {
        page(
            &query,
            json!({ "kind": "branches", "search": search }),
            offset,
        )
    };
    let last_page = branches_page("", 1900);
    assert_eq!(last_page["items"], json!(branches(1900..2000)));
    assert_eq!(last_page["total"], 2_000);
    // "b-1" matches the 1,000 branches b-1000..b-1999 and no other.
    let searched = branches_page("b-1", 950);
    assert_eq!(searched["items"], json!(branches(1950..2000)));
    assert_eq!(searched["total"], 1_000);

    // The Cost trend day 2028-01-04 is day 399, Turns 1,197,000..1,200,000: sessions 47,880..48,000,
    // 25 Turns each, 100 to the first page and 20 to the second.
    let mut day_query = scale_query_json();
    day_query["costDay"] = json!("2028-01-04");
    let day_query = query_of(day_query);
    let first = page(&day_query, json!({ "kind": "daySessions" }), 0);
    let second = page(&day_query, json!({ "kind": "daySessions" }), 100);
    assert_eq!(first["items"].as_array().unwrap().len(), 100);
    assert_eq!(second["items"].as_array().unwrap().len(), 20);
    assert_eq!(first["total"], 120);
    assert_eq!(second["total"], 120);
    let sessions: Vec<&Value> = first["items"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["items"].as_array().unwrap())
        .collect();
    for session in &sessions {
        assert_eq!(session["tally"]["turns"], 25, "{session}");
    }
    let ids: BTreeSet<String> = sessions
        .iter()
        .map(|session| session["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        ids,
        (47_880..48_000).map(session_id).collect::<BTreeSet<_>>()
    );
}
