use super::*;
use crate::diagnostics::result_detail;
use crate::http::http_client_with_timeouts;
use crate::jira::session::{commit_if_current, ConnectInfo, JiraAccount, Session};
use crate::jira::test_support::{
    bulk_page, canonical, changelog_route, per_issue_page, too_many_requests, BULK,
    BULK_CREATED_ISO, FIRST_CLOUDID, LISTING, PER_ISSUE_CREATED,
};
use crate::jira::validate::valid_issue_key;
use crate::test_support::{
    json_response, request_line, scripted_http_server, scripted_http_server_in_turn,
    ScriptedServer, ThreadLogCapture,
};
use serde_json::json;
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

// A connected session at `epoch`: run_pull reads the cancel bit, the changelog cache and the
// sticky bulk disable off it, and commit_cache_if_current fences its one write against this
// same epoch — so the epoch must be set, not left at the default.
fn test_pull_session(epoch: u64) -> JiraSession {
    let js = JiraSession::default();
    let mut g = lock_field(&js.session);
    g.current = Some(Session::Basic {
        site: "team.atlassian.net".to_string(),
        email: "e".to_string(),
        token: "t".to_string(),
        account: JiraAccount::default(),
    });
    g.epoch = epoch;
    drop(g);
    js
}

// One board-listing page from (key, id, updated) rows, terminating on its first hit (isLast).
// Each row carries what flatten_page_issues requires of a VALID row: a canonical key, a
// digit-only id and a non-null fields object — anything less is recorded as partial instead.
// Every row is an honest NEVER-MOVED issue: the create category, and a category date equal to
// `created` — so moved_since_creation is false for it and the bulk drain owes it no answer.
fn listing_page(rows: &[(&str, &str, &str)]) -> Value {
    let issues: Vec<Value> = rows
        .iter()
        .map(|(key, id, updated)| {
            json!({
                "key": key,
                "id": id,
                "fields": {
                    "summary": key,
                    "status": { "name": "To Do", "statusCategory": { "name": "To Do", "key": "new" } },
                    "created": LISTING_CREATED,
                    "statuscategorychangedate": LISTING_CREATED,
                    "updated": updated,
                    "customfield_10021": Value::Null,
                },
            })
        })
        .collect();
    json!({ "issues": issues, "total": rows.len(), "isLast": true })
}

// The listing `created` every fixture row carries, and the value its category date equals
// until mark_moved advances it.
const LISTING_CREATED: &str = "2026-03-01T09:00:00.000+0000";

// Turn one listed row into a PROVEN mover: Done category, category date a day after creation.
fn mark_moved(page: &mut Value, id: &str) {
    let row = page["issues"]
        .as_array_mut()
        .expect("a listing page")
        .iter_mut()
        .find(|issue| issue["id"] == json!(id))
        .expect("the id is listed");
    row["fields"]["status"] =
        json!({ "name": "Done", "statusCategory": { "name": "Done", "key": "done" } });
    row["fields"]["statuscategorychangedate"] = json!("2026-03-02T09:00:00.000+0000");
}

// Drive the composed pull against a scripted server as `auth`: board mode (board 42), the default
// flag field. Short timeouts so an unscripted route fails the test quickly rather than stalling it.
// Every tick is recorded as (phase, done, total) in the order the channel carried it — the
// JS-facing contract the bar is painted from — for the tests that assert on it.
async fn pull_recording_progress(
    js: &JiraSession,
    server: &ScriptedServer,
    epoch: u64,
    auth: &RequestAuth,
) -> (Result<PullResult, JiraFailure>, Vec<(String, usize, usize)>) {
    let ticks = std::sync::Arc::new(Mutex::new(Vec::new()));
    let sink = std::sync::Arc::clone(&ticks);
    let on_progress = Channel::new(move |body| {
        let tauri::ipc::InvokeResponseBody::Json(text) = body else {
            panic!("a progress tick is JSON")
        };
        let v: Value = serde_json::from_str(&text).expect("a progress tick parses");
        lock_field(&sink).push((
            v["phase"].as_str().expect("phase").to_string(),
            v["done"].as_u64().expect("done") as usize,
            v["total"].as_u64().expect("total") as usize,
        ));
        Ok(())
    });
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let result = run_pull(
        js,
        auth,
        &client,
        &server.base,
        epoch,
        "FS",
        Some(42),
        "customfield_10021",
        &on_progress,
    )
    .await;
    let recorded = lock_field(&ticks).clone();
    (result, recorded)
}

// The same drive, signed in with an API token, for the tests that only read the result.
async fn pull(
    js: &JiraSession,
    server: &ScriptedServer,
    epoch: u64,
) -> Result<PullResult, JiraFailure> {
    pull_recording_progress(
        js,
        server,
        epoch,
        &RequestAuth::Fixed("Basic test-only".into()),
    )
    .await
    .0
}

#[tokio::test]
async fn a_label_matched_flag_item_under_a_foreign_field_id_is_logged_on_the_per_issue_path() {
    // Only the per-issue feed can carry an item the label branch caught under a fieldId
    // that is not the resolved flag id (bulk's `fieldIds` filter drops it server-side), so the
    // shared per-issue resolver must count it on every fetch it performs and say so — counts
    // only, never a key. Driven through the whole-drain fallback so every issue takes that
    // feed. The history is still shipped: detection is a signal, not a filter. Hand-authored.
    let (upd1, upd2) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
    );
    let listing = listing_page(&[("FS-1", "10001", upd1), ("FS-2", "10002", upd2)]);
    // FS-1's flag history sits under customfield_99999 with the label "Flagged": the label net
    // keeps it, the id does not match the pull's resolved customfield_10021.
    let foreign_flag_page = json!({
        "values": [
            {
                "created": PER_ISSUE_CREATED,
                "items": [{ "field": "Flagged", "fieldId": "customfield_99999", "fromString": Value::Null, "toString": "Impediment" }],
            },
            {
                "created": PER_ISSUE_CREATED,
                "items": [{ "field": "status", "fieldId": "status", "fromString": "To Do", "toString": "Done-1" }],
            },
        ],
        "total": 2,
    });
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        (BULK.to_string(), json_response(500, &json!({}))),
        (
            changelog_route("FS-1", 0),
            json_response(200, &foreign_flag_page),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
    ]);
    let capture = ThreadLogCapture::start();

    let js = test_pull_session(7);
    let result = pull(&js, &server, 7)
        .await
        .expect("the pull must still deliver");

    assert!(
        !result.partial,
        "detection is a signal, never a failed issue"
    );
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    // The foreign-id flag item ships in FS-1's row exactly as the label net kept it.
    let fs1 = &result.issues[0];
    assert_eq!(fs1["key"], "FS-1");
    assert_eq!(
        fs1["changelog"]["histories"][0]["items"][0]["fieldId"],
        "customfield_99999"
    );

    // The loud signal, filtered to this test's exact line among this thread's own lines.
    let mismatch_lines = capture
        .lines()
        .iter()
        .filter(|line| {
            line.as_str() == "changelog flag id mismatch: path=fallback issues=1 items=1"
        })
        .count();
    assert_eq!(
        mismatch_lines, 1,
        "the foreign-id flag item must be logged as a flag id mismatch"
    );
}

#[tokio::test]
async fn bulk_drain_failure_falls_back_to_the_per_issue_feed_for_every_miss() {
    // Acceptance 1. When the bulk drain fails AS A WHOLE the pull must not thin out: every miss
    // is re-resolved through the per-issue feed, so the result is COMPLETE — not partial with
    // three named failures, and above all never three silently empty changelogs, which is the
    // corruption docs/ARCHITECTURE.md forbids. Expectations below are hand-authored.
    let (upd1, upd2, upd3) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
        "2026-03-02T11:00:00.000+0000",
    );
    let listing = listing_page(&[
        ("FS-1", "10001", upd1),
        ("FS-2", "10002", upd2),
        ("FS-3", "10003", upd3),
    ]);
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // The whole-drain failure: a transport error on the bulk endpoint, not a 429 (which
        // would buy a multi-second backoff instead of an immediate fallback).
        (BULK.to_string(), json_response(500, &json!({}))),
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
        (
            changelog_route("FS-3", 0),
            json_response(200, &per_issue_page(&["Done-3"], 1)),
        ),
    ]);

    let js = test_pull_session(7);
    let result = pull(&js, &server, 7)
        .await
        .expect("the fallback must still deliver a pull");

    assert!(!result.partial, "a fully re-resolved pull is not partial");
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    assert!(
        result.error_kinds.is_empty(),
        "a whole-drain failure is not a failed-ISSUE kind"
    );
    // A transport failure is judged per pull: only the omission proof (and the parity mismatch)
    // switches bulk off for the epoch, because a transient 500 does not indict the endpoint.
    assert_eq!(
        *lock_field(&js.bulk_disabled_epoch),
        None,
        "a transport failure is never sticky"
    );
    // Listing order, and each row's histories as authored — not an empty vec, and not a row
    // carrying another issue's transition.
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("FS-1", json!([canonical(PER_ISSUE_CREATED, "Done-1")])),
            ("FS-2", json!([canonical(PER_ISSUE_CREATED, "Done-2")])),
            ("FS-3", json!([canonical(PER_ISSUE_CREATED, "Done-3")])),
        ]
    );

    // What went ON THE WIRE, exactly: one listing GET, the one failed bulk POST, then one
    // per-issue GET per miss at startAt=0 (concurrent, so any order) and NOTHING else — the
    // fallback arm assigns no probe sample, so no probe GET may appear either.
    let lines = server.request_lines();
    assert_eq!(lines.len(), 5, "requests: {lines:?}");
    assert!(
        lines[0].starts_with(LISTING),
        "first request must be the listing: {}",
        lines[0]
    );
    assert_eq!(lines[1], BULK);
    let mut fell_back = lines[2..].to_vec();
    fell_back.sort();
    let mut expected = vec![
        changelog_route("FS-1", 0),
        changelog_route("FS-2", 0),
        changelog_route("FS-3", 0),
    ];
    expected.sort();
    assert_eq!(fell_back, expected);

    // …and the pull commits what it established, each entry tagged with the listing `updated`
    // that preceded its fetch.
    let cache = lock_field(&js.changelog_cache);
    let entries = &cache
        .as_ref()
        .expect("a successful pull commits its cache")
        .entries;
    let mut committed: Vec<(&str, &str, Value)> = entries
        .iter()
        .map(|(id, (updated, histories))| {
            (
                id.as_str(),
                updated.as_str(),
                Value::Array(histories.clone()),
            )
        })
        .collect();
    committed.sort_by(|a, b| a.0.cmp(b.0));
    assert_eq!(
        committed,
        vec![
            (
                "10001",
                upd1,
                json!([canonical(PER_ISSUE_CREATED, "Done-1")])
            ),
            (
                "10002",
                upd2,
                json!([canonical(PER_ISSUE_CREATED, "Done-2")])
            ),
            (
                "10003",
                upd3,
                json!([canonical(PER_ISSUE_CREATED, "Done-3")])
            ),
        ]
    );
}

#[tokio::test]
async fn a_bulk_drain_refused_for_the_shared_pool_ends_the_pull_without_a_per_issue_fallback() {
    // A Connect with Jira pull whose bulk drain is refused because the
    // shared Jira allowance is spent must end with that refusal, not fall back: every per-issue
    // request would draw the same refusal, and only an Err leaves the board on screen as it was.
    // The per-issue pages are scripted, so a fallback would show up as their requests and a board.
    let listing = listing_page(&[
        ("FS-1", "10001", "2026-03-02T09:00:00.000+0000"),
        ("FS-2", "10002", "2026-03-02T10:00:00.000+0000"),
    ]);
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        (
            BULK.to_string(),
            too_many_requests("jira-quota-global-based", 1200),
        ),
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
    ]);

    let js = test_pull_session(7);
    let (result, _) = pull_recording_progress(
        &js,
        &server,
        7,
        &RequestAuth::Fixed("Bearer test-only".into()),
    )
    .await;

    assert_eq!(
        result.map(|r| r.issues.len()),
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/changelog/bulkfetch",
            reset: Some(1200),
        })
    );
    let lines = server.request_lines();
    assert!(
        !lines.iter().any(|line| line.contains("/changelog?")),
        "no per-issue request may follow the refusal: {lines:?}"
    );
}

#[tokio::test]
async fn a_probe_re_check_refused_for_the_shared_pool_ends_the_pull_without_probing_on() {
    // Bulk answers every issue and the probe's per-issue truth disagrees
    // with all of it, so the probe re-checks the first issue through bulk, and that re-check is
    // refused because the shared Jira allowance is spent. The pull must end with the refusal:
    // recording it as a failed re-check would re-check every other probed issue against the same
    // spent allowance and then ship bulk's disputed board.
    let listing = listing_page(&[
        ("FS-1", "10001", "2026-03-02T09:00:00.000+0000"),
        ("FS-2", "10002", "2026-03-02T10:00:00.000+0000"),
        ("FS-3", "10003", "2026-03-02T11:00:00.000+0000"),
    ]);
    let server = scripted_http_server_in_turn(vec![
        (LISTING.to_string(), vec![json_response(200, &listing)]),
        (
            BULK.to_string(),
            vec![
                json_response(
                    200,
                    &bulk_page(&[
                        ("10001", &["Bulk-1"]),
                        ("10002", &["Bulk-2"]),
                        ("10003", &["Bulk-3"]),
                    ]),
                ),
                too_many_requests("jira-quota-global-based", 1200),
            ],
        ),
        (
            changelog_route("FS-1", 0),
            vec![json_response(200, &per_issue_page(&["Done-1"], 1))],
        ),
        (
            changelog_route("FS-2", 0),
            vec![json_response(200, &per_issue_page(&["Done-2"], 1))],
        ),
        (
            changelog_route("FS-3", 0),
            vec![json_response(200, &per_issue_page(&["Done-3"], 1))],
        ),
    ]);

    let js = test_pull_session(7);
    let (result, _) = pull_recording_progress(
        &js,
        &server,
        7,
        &RequestAuth::Fixed("Bearer test-only".into()),
    )
    .await;

    assert_eq!(
        result.map(|r| r.issues.len()),
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/changelog/bulkfetch",
            reset: Some(1200),
        })
    );
    // The first drain, then the one refused re-check, and nothing after it: no other issue is
    // re-checked and the listing is not re-resolved.
    let lines = server.request_lines();
    let bulk_requests = lines.iter().filter(|line| line.starts_with(BULK)).count();
    assert_eq!(bulk_requests, 2, "{lines:?}");
    assert!(
        lines.last().is_some_and(|line| line.starts_with(BULK)),
        "no request may follow the refused re-check: {lines:?}"
    );
}

#[tokio::test]
async fn a_clean_drain_omitting_only_never_moved_issues_is_resolved_per_issue_without_fallback() {
    // A 200 whose issueChangeLogs is EMPTY for ten requested ids that NEVER
    // MOVED is exactly what a fresh planning board looks like on a working endpoint: nothing to
    // return under the `status` filter. Reading it as a systemic failure would
    // and logged a fallback on every first pull of such a board; the omission proof owes these
    // rows nothing, so the pull takes the ordinary absent-set path with no fallback and no
    // sticky disable. On the wire the two paths are identical (every miss is resolved per issue
    // either way, and an empty drain map samples no probe), so the observers are the sticky
    // flag, which stays unset, and this thread's own log capture, which holds no fallback line.
    // Hand-authored.
    let keys: Vec<String> = (1..=10).map(|i| format!("FS-{i}")).collect();
    let ids: Vec<String> = (1..=10).map(|i| format!("{}", 10000 + i)).collect();
    let updated = "2026-03-02T09:00:00.000+0000";
    let rows: Vec<(&str, &str, &str)> = keys
        .iter()
        .zip(ids.iter())
        .map(|(k, id)| (k.as_str(), id.as_str(), updated))
        .collect();
    let listing = listing_page(&rows);
    let mut routes = vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // The clean drain: a well-formed page that names no issue at all.
        (BULK.to_string(), json_response(200, &bulk_page(&[]))),
    ];
    for (i, key) in keys.iter().enumerate() {
        let done = format!("Done-{}", i + 1);
        routes.push((
            changelog_route(key, 0),
            json_response(200, &per_issue_page(&[done.as_str()], 1)),
        ));
    }
    let server = scripted_http_server(routes);
    let capture = ThreadLogCapture::start();

    let js = test_pull_session(7);
    let result = pull(&js, &server, 7)
        .await
        .expect("the absent-set path must deliver a pull");

    assert!(!result.partial, "a fully resolved pull is not partial");
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    assert!(
        result.error_kinds.is_empty(),
        "an absent-set resolution is not a failed-ISSUE kind"
    );
    let expected_rows: Vec<(&str, Value)> = keys
        .iter()
        .enumerate()
        .map(|(i, key)| {
            (
                key.as_str(),
                json!([canonical(PER_ISSUE_CREATED, &format!("Done-{}", i + 1))]),
            )
        })
        .collect();
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(rows, expected_rows);

    // The drain was NOT judged broken: no proven mover was omitted, so bulk stays on.
    assert_eq!(
        *lock_field(&js.bulk_disabled_epoch),
        None,
        "a never-moved board is not a broken drain"
    );
    // And no fallback was logged by THIS pull: the capture holds only this thread's lines, so
    // a parallel test's fallback cannot leak in. The probe line logged after the pull proves
    // the capture was live, so an empty capture is an absence and not a dead sink.
    log::info!("sink probe: never-moved board");
    let lines = capture.lines();
    assert!(
        lines.contains(&"sink probe: never-moved board".to_string()),
        "the capture must be live: {lines:?}"
    );
    let logged = |prefix: &str| lines.iter().filter(|line| line.starts_with(prefix)).count();
    assert_eq!(
        logged("changelog bulk fallback"),
        0,
        "a never-moved board must not fall back: {lines:?}"
    );
    assert_eq!(
        logged("changelog bulk disabled"),
        0,
        "a never-moved board must not disable bulk: {lines:?}"
    );

    // On the wire: one listing GET, the one empty bulk POST, then one per-issue GET per miss
    // at startAt=0 (concurrent, so any order) and NOTHING else — no probe GET, because an empty
    // drain map samples nobody.
    let lines = server.request_lines();
    assert_eq!(lines.len(), 12, "requests: {lines:?}");
    assert!(
        lines[0].starts_with(LISTING),
        "first request must be the listing: {}",
        lines[0]
    );
    assert_eq!(lines[1], BULK);
    let mut fell_back = lines[2..].to_vec();
    fell_back.sort();
    let mut expected: Vec<String> = keys.iter().map(|key| changelog_route(key, 0)).collect();
    expected.sort();
    assert_eq!(fell_back, expected);
}

#[tokio::test]
async fn a_drain_omitting_a_proven_mover_falls_back_and_disables_bulk_for_the_epoch() {
    // The listing proves FS-2 moved (Done, category date after creation), and the bulk
    // answer names FS-1 and FS-3 but not FS-2: impossible on a working endpoint, so the WHOLE
    // pull takes the per-issue fallback (every miss, not just the absent id — FS-1 and FS-3 carry
    // per-issue histories, not the bulk ones they were answered with), says so under the proof's
    // own kind with counts only, and switches bulk off for the rest of the epoch. The second
    // pull then sends no bulk request; its fingerprint reads the unfiltered regime, so the
    // filtered cache is dropped structurally and the board is fetched per issue once more.
    // Expectations are hand-authored.
    let (upd1, upd2, upd3) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
        "2026-03-02T11:00:00.000+0000",
    );
    let mut listing = listing_page(&[
        ("FS-1", "10001", upd1),
        ("FS-2", "10002", upd2),
        ("FS-3", "10003", upd3),
    ]);
    mark_moved(&mut listing, "10002");
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // A clean 200 that omits the proven mover.
        (
            BULK.to_string(),
            json_response(
                200,
                &bulk_page(&[("10001", &["Bulk-1"]), ("10003", &["Bulk-3"])]),
            ),
        ),
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
        (
            changelog_route("FS-3", 0),
            json_response(200, &per_issue_page(&["Done-3"], 1)),
        ),
    ]);
    let capture = ThreadLogCapture::start();

    let js = test_pull_session(7);
    let result = pull(&js, &server, 7)
        .await
        .expect("the fallback must still deliver a pull");

    assert!(!result.partial, "a fully re-resolved pull is not partial");
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    assert!(
        result.error_kinds.is_empty(),
        "a whole-drain failure is not a failed-ISSUE kind"
    );
    // Every row carries its PER-ISSUE history: the bulk answers for FS-1 and FS-3 were discarded
    // with the broken drain rather than merged and topped up through the absent-set path.
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("FS-1", json!([canonical(PER_ISSUE_CREATED, "Done-1")])),
            ("FS-2", json!([canonical(PER_ISSUE_CREATED, "Done-2")])),
            ("FS-3", json!([canonical(PER_ISSUE_CREATED, "Done-3")])),
        ]
    );

    // The loud signals, counts and kinds only. The capture holds this thread's own lines, so
    // each exact line carries an exact total: this scenario fires each emit site once.
    let count = |wanted: &str| {
        capture
            .lines()
            .iter()
            .filter(|line| line.as_str() == wanted)
            .count()
    };
    assert_eq!(
        count("changelog bulk proof: requested=3 omitted-movers=1"),
        1,
        "the proof names the batch's counts"
    );
    assert_eq!(
        count("changelog bulk fallback: changelog-bulk-omits-moved"),
        1,
        "the drain fell back under the proof's kind"
    );
    assert_eq!(
        count("changelog bulk disabled: changelog-bulk-omits-moved"),
        1,
        "the disable is logged once, where it happens"
    );
    assert_eq!(
        *lock_field(&js.bulk_disabled_epoch),
        Some(7),
        "the proof is sticky for the epoch it judged"
    );

    // On the wire: one listing GET, the one bulk POST, then one per-issue GET per miss at
    // startAt=0 (concurrent, so any order) and NOTHING else — no probe GET, because the
    // fallback arm assigns no probe sample.
    let lines = server.request_lines();
    assert_eq!(lines.len(), 5, "requests: {lines:?}");
    assert!(
        lines[0].starts_with(LISTING),
        "first request must be the listing: {}",
        lines[0]
    );
    assert_eq!(lines[1], BULK);
    let mut fell_back = lines[2..].to_vec();
    fell_back.sort();
    let mut expected = vec![
        changelog_route("FS-1", 0),
        changelog_route("FS-2", 0),
        changelog_route("FS-3", 0),
    ];
    expected.sort();
    assert_eq!(fell_back, expected);

    // The second pull of the same epoch: no bulk request at all, and — the cache consequence of
    // NOT clearing on the proof — the unfiltered fingerprint rejects the filtered entries, so
    // all three issues are fetched per issue once more rather than served from cache.
    pull(&js, &server, 7)
        .await
        .expect("the sticky fallback delivers a pull");
    let lines = server.request_lines();
    assert_eq!(lines.len(), 9, "requests after the second pull: {lines:?}");
    assert_eq!(
        lines.iter().filter(|l| l.as_str() == BULK).count(),
        1,
        "the sticky disable sends no second bulk request"
    );
    assert!(
        lines[5].starts_with(LISTING),
        "the second pull begins with its listing: {}",
        lines[5]
    );
    let mut again = lines[6..].to_vec();
    again.sort();
    assert_eq!(
        again, expected,
        "every issue re-fetched per issue under the unfiltered regime"
    );
}

#[tokio::test]
async fn an_unresolved_id_is_named_failed_through_the_composed_pull() {
    // Acceptance 3. Bulk omits one id, and the per-issue resolve of that absent id then fails:
    // the issue reaches the emit walk as None and must be NAMED — partial, in `errors`, counted
    // by kind — never shipped as a row with an empty changelog, while the issues bulk did answer
    // ship their bulk histories untouched. Expectations below are hand-authored.
    let (upd1, upd2, upd3) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
        "2026-03-02T11:00:00.000+0000",
    );
    let listing = listing_page(&[
        ("FS-1", "10001", upd1),
        ("FS-2", "10002", upd2),
        ("FS-3", "10003", upd3),
    ]);
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // Bulk answers 10001 and 10003 and says nothing at all about 10002 — absent, which is
        // NOT the same as an answered issue that never moved.
        (
            BULK.to_string(),
            json_response(
                200,
                &bulk_page(&[("10001", &["Done-1"]), ("10003", &["Done-3"])]),
            ),
        ),
        // The absent id's per-issue resolve fails, so nothing establishes its changelog.
        (changelog_route("FS-2", 0), json_response(500, &json!({}))),
        // The parity probe re-fetches the bulk-answered issues per issue; these pages carry the
        // SAME items as their bulk entries, so probe_verdict (which ignores `created` and order)
        // agrees and the pull does not re-resolve the whole listing.
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-3", 0),
            json_response(200, &per_issue_page(&["Done-3"], 1)),
        ),
    ]);

    let js = test_pull_session(7);
    let result = pull(&js, &server, 7)
        .await
        .expect("one failed issue must not fail the pull");

    assert!(result.partial, "an unresolved issue makes the pull partial");
    assert_eq!(result.errors, vec!["FS-2"]);
    assert_eq!(result.error_kinds.len(), 1, "one failed issue, one kind");
    assert_eq!(result.error_kinds[0].kind, "http-500 on /changelog");
    assert_eq!(result.error_kinds[0].count, 1);
    // Two rows only, in listing order, each carrying BULK's history rendered from its epoch
    // `created` — never the per-issue page the probe fetched, and never an empty vec for FS-2.
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("FS-1", json!([canonical(BULK_CREATED_ISO, "Done-1")])),
            ("FS-3", json!([canonical(BULK_CREATED_ISO, "Done-3")])),
        ]
    );

    // What went ON THE WIRE, exactly: the listing GET, the one bulk POST, the absent-set resolve
    // (which precedes the probe), then the probe's two GETs and nothing else — a whole-listing
    // re-resolve would show up here as extra lines.
    let lines = server.request_lines();
    assert_eq!(lines.len(), 5, "requests: {lines:?}");
    assert!(
        lines[0].starts_with(LISTING),
        "first request must be the listing: {}",
        lines[0]
    );
    assert_eq!(lines[1], BULK);
    assert_eq!(lines[2], changelog_route("FS-2", 0));
    let mut probed = lines[3..].to_vec();
    probed.sort();
    let mut expected_probe = vec![changelog_route("FS-1", 0), changelog_route("FS-3", 0)];
    expected_probe.sort();
    assert_eq!(probed, expected_probe);
    // …and bulk was asked for every miss, cache being empty: the absence of 10002 is the
    // response's doing, not the request's.
    let raw = lock_field(&server.requests)[1].clone();
    let body: Value = serde_json::from_str(
        raw.split("\r\n\r\n")
            .nth(1)
            .expect("the bulk POST has a body"),
    )
    .expect("the bulk body is JSON");
    assert_eq!(body["issueIdsOrKeys"], json!(["10001", "10002", "10003"]));

    // The commit stores only what this pull ESTABLISHED: no 10002 entry, so the next pull
    // re-fetches it instead of reusing an empty history as if it were an answer.
    let cache = lock_field(&js.changelog_cache);
    let entries = &cache
        .as_ref()
        .expect("a partial pull still commits what it established")
        .entries;
    let mut committed: Vec<(&str, &str, Value)> = entries
        .iter()
        .map(|(id, (updated, histories))| {
            (
                id.as_str(),
                updated.as_str(),
                Value::Array(histories.clone()),
            )
        })
        .collect();
    committed.sort_by(|a, b| a.0.cmp(b.0));
    assert_eq!(
        committed,
        vec![
            (
                "10001",
                upd1,
                json!([canonical(BULK_CREATED_ISO, "Done-1")])
            ),
            (
                "10003",
                upd3,
                json!([canonical(BULK_CREATED_ISO, "Done-3")])
            ),
        ]
    );
}

#[tokio::test]
async fn a_parity_mismatch_re_resolves_the_listing_under_its_own_progress_phase() {
    // Bulk answers every issue, the probe's per-issue truth disagrees with all of it, and
    // the re-check (the same bulk route, so the same answer) still disagrees: a genuine mismatch,
    // so the whole listing is re-fetched per issue. The bar that restarts from zero must do so
    // under PHASE_CHANGELOG_RERESOLVE, and its FIRST tick must be the zero, sent before any
    // issue completes — that tick is what the JS names the restart from. Expectations below are
    // hand-authored from the tick rules, never read back from a run.
    let (upd1, upd2, upd3) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
        "2026-03-02T11:00:00.000+0000",
    );
    let listing = listing_page(&[
        ("FS-1", "10001", upd1),
        ("FS-2", "10002", upd2),
        ("FS-3", "10003", upd3),
    ]);
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // Bulk's transitions differ from the per-issue feed's on every issue — probe_verdict
        // compares items, so a different `toString` is a disagreement, not a normalisation gap.
        (
            BULK.to_string(),
            json_response(
                200,
                &bulk_page(&[
                    ("10001", &["Bulk-1"]),
                    ("10002", &["Bulk-2"]),
                    ("10003", &["Bulk-3"]),
                ]),
            ),
        ),
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
        (
            changelog_route("FS-3", 0),
            json_response(200, &per_issue_page(&["Done-3"], 1)),
        ),
    ]);

    let js = test_pull_session(7);
    let (result, ticks) = pull_recording_progress(
        &js,
        &server,
        7,
        &RequestAuth::Fixed("Basic test-only".into()),
    )
    .await;
    let result =
        result.expect("a mismatch degrades to the per-issue baseline, never fails the pull");

    // The channel, in order: the one listing page; the determinate switch at zero; bulk
    // crediting all three issues in one tick; then the restart at ZERO under the re-resolve
    // phase and its three per-issue ticks (each a new integer percent of 3, so none is
    // throttled). Nothing under the plain "changelog" phase follows the restart: the JS
    // announces on the first re-resolve tick, and a later old-phase tick would be unnamed work.
    let t = |phase: &str, done: usize, total: usize| (phase.to_string(), done, total);
    assert_eq!(
        ticks,
        vec![
            t("listing", 3, 0),
            t("changelog", 0, 3),
            t("changelog", 3, 3),
            t(PHASE_CHANGELOG_RERESOLVE, 0, 3),
            t(PHASE_CHANGELOG_RERESOLVE, 1, 3),
            t(PHASE_CHANGELOG_RERESOLVE, 2, 3),
            t(PHASE_CHANGELOG_RERESOLVE, 3, 3),
        ]
    );
    // What ships is the per-issue truth, complete — never bulk's disputed rows — and bulk is
    // switched off for the rest of this epoch.
    assert!(!result.partial, "a fully re-resolved pull is not partial");
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("FS-1", json!([canonical(PER_ISSUE_CREATED, "Done-1")])),
            ("FS-2", json!([canonical(PER_ISSUE_CREATED, "Done-2")])),
            ("FS-3", json!([canonical(PER_ISSUE_CREATED, "Done-3")])),
        ]
    );
    assert_eq!(*lock_field(&js.bulk_disabled_epoch), Some(7));
}

// The fingerprint a seeded cache carries, HAND-AUTHORED from the rules each component states —
// never built by calling field_ids_in_force or copying run_pull's expression, which would only
// prove the pull agrees with itself. `base` is the loopback base the pull runs against, which is
// the tenant pin run_pull writes into `site`.
fn seeded_fingerprint(base: &str) -> CacheFingerprint {
    CacheFingerprint {
        site: base.to_string(),
        scope: "42".to_string(),
        flag_field: "customfield_10021".to_string(),
        field_ids: vec!["status".to_string(), "customfield_10021".to_string()],
        mode: "board".to_string(),
        epoch: 7,
    }
}

#[tokio::test]
async fn cache_hits_skip_bulk_and_a_volunteered_id_never_overwrites_one() {
    // Acceptance 4. Three rules in one pull: an unchanged issue is served from the cache with NO
    // bulk request for it; an id the bulk answer volunteers that this pull never asked for is
    // dropped rather than allowed to overwrite that hit with an empty history; and the commit
    // stores the newly established entry ALONGSIDE the untouched hit. Expectations are authored
    // here, not read back from the code under test.
    let (upd1, upd2) = (
        "2026-03-02T09:00:00.000+0000",
        "2026-03-02T10:00:00.000+0000",
    );
    // The cached history for FS-1 — distinguishable from anything this pull could fetch, so a
    // row carrying it can only have come from the cache.
    let hit = canonical(PER_ISSUE_CREATED, "Cached-1");
    let mut listing = listing_page(&[("FS-1", "10001", upd1), ("FS-2", "10002", upd2)]);
    listing["issues"][0]["fields"]["parent"] = json!({ "key": "OUTSIDE-9" });
    let server = scripted_http_server(vec![
        (LISTING.to_string(), json_response(200, &listing)),
        // The drain answers the ONE id it was asked for, and volunteers 10001 with an EMPTY
        // history — the hostile shape: unrequested, and empty rather than absent, so an
        // unguarded merge would look like a legitimate "this issue has no changelog" answer.
        (
            BULK.to_string(),
            json_response(200, &bulk_page(&[("10002", &["Done-2"]), ("10001", &[])])),
        ),
        // The parity probe re-fetches the one bulk-answered issue; this page carries the SAME
        // items, so probe_verdict agrees and no whole-listing re-resolve follows. There is
        // deliberately NO route for FS-1: any GET for it would be answered 404 and recorded.
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
    ]);

    let js = test_pull_session(7);
    // Seeded under exactly this pull's rules, so the hit is admitted on its merits (fingerprint
    // equal, listing `updated` unchanged) rather than by a weakened gate.
    let entries = std::collections::HashMap::from([(
        "10001".to_string(),
        (upd1.to_string(), vec![hit.clone()]),
    )]);
    *lock_field(&js.changelog_cache) = Some(ChangelogCache {
        fingerprint: seeded_fingerprint(&server.base),
        entries,
    });

    let result = pull(&js, &server, 7)
        .await
        .expect("a cached pull must still deliver");

    assert!(!result.partial, "both issues resolved");
    assert!(
        result.errors.is_empty(),
        "no issue failed, got {:?}",
        result.errors
    );
    // FS-1 ships the CACHED history, never the volunteered empty vec; FS-2 ships bulk's.
    let rows: Vec<(&str, Value)> = result
        .issues
        .iter()
        .map(|row| {
            (
                row["key"].as_str().unwrap(),
                row["changelog"]["histories"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("FS-1", json!([hit])),
            ("FS-2", json!([canonical(BULK_CREATED_ISO, "Done-2")]))
        ]
    );

    assert_eq!(
        result.issues[0]["fields"]["parent"],
        json!({ "key": "OUTSIDE-9" })
    );

    // What went ON THE WIRE, exactly: the listing GET, one bulk POST, one probe GET.
    let lines = server.request_lines();
    assert_eq!(lines.len(), 3, "requests: {lines:?}");
    assert!(
        lines[0].starts_with(LISTING),
        "first request must be the listing: {}",
        lines[0]
    );
    assert_eq!(lines[1], BULK);
    assert_eq!(lines[2], changelog_route("FS-2", 0));
    assert!(
        !lines.iter().any(|l| l.contains("/issue/FS-1/")),
        "the hit must cost no request: {lines:?}"
    );
    // …and the drain was asked for the MISS only: 10001's absence from the body is the cache
    // partition's doing, not the response's.
    let raw = lock_field(&server.requests)[1].clone();
    let body: Value = serde_json::from_str(
        raw.split("\r\n\r\n")
            .nth(1)
            .expect("the bulk POST has a body"),
    )
    .expect("the bulk body is JSON");
    assert_eq!(body["issueIdsOrKeys"], json!(["10002"]));

    // The commit carries BOTH: the hit re-tagged with the same unchanged `updated`, and the
    // newly established entry — a commit that dropped either would cost the next pull the board.
    let cache = lock_field(&js.changelog_cache);
    let committed = cache.as_ref().expect("a finishing pull commits its cache");
    assert!(
        committed.fingerprint == seeded_fingerprint(&server.base),
        "the regime is unchanged"
    );
    let mut stored: Vec<(&str, &str, Value)> = committed
        .entries
        .iter()
        .map(|(id, (updated, histories))| {
            (
                id.as_str(),
                updated.as_str(),
                Value::Array(histories.clone()),
            )
        })
        .collect();
    stored.sort_by(|a, b| a.0.cmp(b.0));
    assert_eq!(
        stored,
        vec![
            ("10001", upd1, json!([hit])),
            (
                "10002",
                upd2,
                json!([canonical(BULK_CREATED_ISO, "Done-2")])
            ),
        ]
    );
}

#[tokio::test]
async fn parent_is_requested_on_both_listing_routes() {
    for (board_id, route) in [(Some(42), LISTING), (None, "GET /rest/api/3/search/jql?")] {
        let server = scripted_http_server(vec![(
            route.to_string(),
            json_response(200, &listing_page(&[])),
        )]);
        let js = test_pull_session(7);
        let client =
            http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
        let on_progress = Channel::new(|_| Ok(()));
        let result = run_pull(
            &js,
            &RequestAuth::Fixed("Basic test-only".into()),
            &client,
            &server.base,
            7,
            "FS",
            board_id,
            "customfield_10021",
            &on_progress,
        )
        .await
        .expect("a terminated empty listing succeeds");
        assert!(!result.partial);
        assert!(result.errors.is_empty());
        assert!(result.issues.is_empty());
        let lines = server.request_lines();
        assert_eq!(lines.len(), 1, "no parent-detail request: {lines:?}");
        assert!(lines[0].starts_with(route));
        let target = lines[0].strip_prefix("GET ").unwrap();
        let url = reqwest::Url::parse(&format!("{}{target}", server.base)).unwrap();
        let fields = url
            .query_pairs()
            .find(|(key, _)| key == "fields")
            .expect("the listing requests its fields")
            .1;
        assert!(
            fields.split(',').any(|field| field == "parent"),
            "{board_id:?}: {fields}"
        );
    }
}

// The `fields` query value every listing request carries, HAND-ENCODED as the form encoder writes
// it (`,` as %2C), so a route key below is also the assertion the page was asked for byte for byte.
const LISTING_FIELDS_QUERY: &str = "summary%2Cissuetype%2Cstatus%2Cresolution%2Cpriority%2Cassignee%2Creporter%2Cproject%2Cparent%2Clabels%2Ccreated%2Cresolutiondate%2Cupdated%2Cstatuscategorychangedate%2Cissuelinks%2Ccustomfield_10021";

fn board_page_route(start_at: u64) -> String {
    format!("GET /rest/agile/1.0/board/42/issue?fields={LISTING_FIELDS_QUERY}&startAt={start_at}&maxResults=100")
}

fn project_page_route(token: Option<&str>) -> String {
    let first = format!("GET /rest/api/3/search/jql?jql=project%3D%22FS%22+ORDER+BY+created+ASC&maxResults=100&fields={LISTING_FIELDS_QUERY}");
    match token {
        Some(t) => format!("{first}&nextPageToken={t}"),
        None => first,
    }
}

// Board 42 when `board_id` is Some, else project FS. No fixture row below is listable, so the pull
// asks for no changelog and the listing routes are the whole script.
async fn pull_listing(
    server: &ScriptedServer,
    board_id: Option<i64>,
) -> Result<PullResult, JiraFailure> {
    let js = test_pull_session(7);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let on_progress = Channel::new(|_| Ok(()));
    run_pull(
        &js,
        &RequestAuth::Fixed("Basic test-only".into()),
        &client,
        &server.base,
        7,
        "FS",
        board_id,
        "customfield_10021",
        &on_progress,
    )
    .await
}

// A 200 answer with one request-capacity header, so json_request logs its rate-limit line.
fn rate_limited_response(body: &Value) -> String {
    let body = body.to_string();
    format!("HTTP/1.1 200 Scripted\r\nContent-Type: application/json\r\nX-RateLimit-Remaining: 42\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

// HAND-AUTHORED from rate_limit_log_lines' format: no points policy, so all else reads unknown.
fn rate_limit_line(endpoint: &str) -> String {
    format!("rate limit: endpoint={endpoint} points.family=unknown points.policy=unknown points.quota=unknown points.window_s=unknown points.remaining=unknown points.reset_s=unknown request.limit=unknown request.remaining=42 request.reset_at=unknown reason=unknown retry_after_s=unknown")
}

fn rate_limit_lines(capture: &ThreadLogCapture) -> Vec<String> {
    capture
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("rate limit: "))
        .collect()
}

#[tokio::test]
async fn board_listing_pages_by_start_at_until_its_total_is_reached() {
    let server = scripted_http_server(vec![
        (
            board_page_route(0),
            json_response(200, &json!({ "issues": [{ "key": "FS-1" }], "total": 2 })),
        ),
        (
            board_page_route(1),
            json_response(
                200,
                &json!({ "issues": [{ "key": "FS-2" }], "total": 2, "nextPageToken": "T" }),
            ),
        ),
    ]);
    let result = pull_listing(&server, Some(42))
        .await
        .expect("a listing that reaches its total succeeds");
    assert_eq!(
        server.request_lines(),
        vec![board_page_route(0), board_page_route(1)]
    );
    assert!(result.issues.is_empty());
    assert!(result.partial);
    assert_eq!(result.errors, vec!["FS-1", "FS-2"]);
}

#[tokio::test]
async fn board_listing_names_its_endpoint_in_rate_limit_lines_and_its_stall_error() {
    let page = rate_limited_response(&json!({ "issues": [{ "key": "FS-1" }], "total": 5 }));
    let server = scripted_http_server(vec![
        (board_page_route(0), page.clone()),
        (board_page_route(1), page),
    ]);
    let capture = ThreadLogCapture::start();
    let error = pull_listing(&server, Some(42))
        .await
        .err()
        .expect("a repeated first issue stalls the listing");
    assert_eq!(
        error,
        JiraFailure::PaginationStalled {
            endpoint: "/board/issue"
        }
    );
    assert_eq!(
        server.request_lines(),
        vec![board_page_route(0), board_page_route(1)]
    );
    assert_eq!(
        rate_limit_lines(&capture),
        vec![rate_limit_line("/board/issue"); 2]
    );
}

#[tokio::test]
async fn project_listing_pages_by_token_until_a_page_carries_none() {
    let server = scripted_http_server(vec![
        (
            project_page_route(None),
            json_response(
                200,
                &json!({ "issues": [{ "key": "FS-1" }], "total": 1, "nextPageToken": "T" }),
            ),
        ),
        (
            project_page_route(Some("T")),
            json_response(200, &json!({ "issues": [{ "key": "FS-2" }], "total": 1 })),
        ),
    ]);
    let result = pull_listing(&server, None)
        .await
        .expect("a listing that runs out of tokens succeeds");
    assert_eq!(
        server.request_lines(),
        vec![project_page_route(None), project_page_route(Some("T"))]
    );
    assert!(result.issues.is_empty());
    assert!(result.partial);
    assert_eq!(result.errors, vec!["FS-1", "FS-2"]);
}

#[tokio::test]
async fn project_listing_names_its_endpoint_in_rate_limit_lines_and_its_stall_error() {
    let server = scripted_http_server(vec![
        (
            project_page_route(None),
            rate_limited_response(&json!({ "issues": [{ "key": "FS-1" }], "nextPageToken": "T" })),
        ),
        (
            project_page_route(Some("T")),
            rate_limited_response(&json!({ "issues": [{ "key": "FS-1" }], "nextPageToken": "U" })),
        ),
    ]);
    let capture = ThreadLogCapture::start();
    let error = pull_listing(&server, None)
        .await
        .err()
        .expect("a repeated first issue stalls the listing");
    assert_eq!(
        error,
        JiraFailure::PaginationStalled {
            endpoint: "/search/jql"
        }
    );
    assert_eq!(
        server.request_lines(),
        vec![project_page_route(None), project_page_route(Some("T"))]
    );
    assert_eq!(
        rate_limit_lines(&capture),
        vec![rate_limit_line("/search/jql"); 2]
    );
}

// The command wrapper logs the failure's text, never the site or token it was given: a unit kind
// that fails before any request, and a context kind a stalled board listing raises.
#[tokio::test]
async fn fetch_logs_its_failure_kind_unchanged() {
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    let server = scripted_http_server(vec![(
        format!("GET /ex/jira/{FIRST_CLOUDID}/rest/agile/1.0/board/42/issue?"),
        json_response(200, &json!({ "issues": [{ "key": "FS-1" }], "total": 5 })),
    )]);
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    lock_field(&state.session).current = Some(Session::OAuth {
        cloudid: FIRST_CLOUDID.to_string(),
        access: "synthetic-access".to_string(),
        site_url: "team.atlassian.net".to_string(),
        account: JiraAccount::default(),
        refresh: None,
        expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
        renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
        generation: 0,
        attempt: 0,
        last_result: None,
        timer_enabled: false,
        renewal: None,
    });
    for (site, failure, line) in [
        (
            "evil.example.com",
            JiraFailure::InvalidSite,
            "fetch failed: invalid-site",
        ),
        (
            "team.atlassian.net",
            JiraFailure::PaginationStalled {
                endpoint: "/board/issue",
            },
            "fetch failed: pagination-stalled on /board/issue",
        ),
    ] {
        let capture = ThreadLogCapture::start();
        let result = jira_fetch(
            app.state(),
            site.into(),
            "FS".into(),
            Some(42),
            "customfield_10021".into(),
            Channel::new(|_| Ok(())),
        )
        .await;
        assert_eq!(result.err(), Some(failure));
        let failed: Vec<String> = capture
            .lines()
            .into_iter()
            .filter(|l| l.starts_with("fetch failed"))
            .collect();
        assert_eq!(failed, vec![line.to_string()]);
    }
}

#[tokio::test]
async fn a_keyless_first_issue_never_trips_the_stall_guard_in_either_listing() {
    for board_id in [Some(42), None] {
        let (routes, expected) = match board_id {
            Some(_) => (
                vec![
                    (
                        board_page_route(0),
                        json_response(200, &json!({ "issues": [{ "id": "10001" }], "total": 2 })),
                    ),
                    (
                        board_page_route(1),
                        json_response(200, &json!({ "issues": [{ "id": "10002" }], "total": 2 })),
                    ),
                ],
                vec![board_page_route(0), board_page_route(1)],
            ),
            None => (
                vec![
                    (
                        project_page_route(None),
                        json_response(
                            200,
                            &json!({ "issues": [{ "id": "10001" }], "nextPageToken": "T" }),
                        ),
                    ),
                    (
                        project_page_route(Some("T")),
                        json_response(200, &json!({ "issues": [{ "id": "10002" }] })),
                    ),
                ],
                vec![project_page_route(None), project_page_route(Some("T"))],
            ),
        };
        let server = scripted_http_server(routes);
        let result = pull_listing(&server, board_id)
            .await
            .expect("a keyless first issue cannot stall the listing");
        assert_eq!(server.request_lines(), expected, "{board_id:?}");
        assert!(result.issues.is_empty(), "{board_id:?}");
        assert!(!result.partial, "{board_id:?}");
        assert!(result.errors.is_empty(), "{board_id:?}");
    }
}

#[tokio::test]
async fn a_page_without_an_issues_array_ends_either_listing_with_nothing_listed() {
    let page = json_response(
        200,
        &json!({ "issues": { "key": "FS-1" }, "total": 5, "nextPageToken": "T" }),
    );
    for board_id in [Some(42), None] {
        let (routes, expected) = match board_id {
            Some(_) => (
                vec![(board_page_route(0), page.clone())],
                vec![board_page_route(0)],
            ),
            None => (
                vec![
                    (project_page_route(None), page.clone()),
                    (
                        project_page_route(Some("T")),
                        json_response(500, &json!({})),
                    ),
                ],
                vec![project_page_route(None)],
            ),
        };
        let server = scripted_http_server(routes);
        let result = pull_listing(&server, board_id)
            .await
            .expect("a page without an issues array ends the listing");
        assert_eq!(server.request_lines(), expected, "{board_id:?}");
        assert!(result.issues.is_empty(), "{board_id:?}");
        assert!(!result.partial, "{board_id:?}");
        assert!(result.errors.is_empty(), "{board_id:?}");
    }
}

// NAMED ANTI-REGRESSION for the cache's per-account invariant. A login attempt stamps
// the epoch BEFORE its /myself round-trip and the previous session stays in force until the
// attempt commits, so one epoch value spans "account A installed, account B pending". A pull
// under A in that window commits A's histories under that value; if B's install left the epoch
// where it was, B's first pull would compute the identical fingerprint and be served A's
// histories — and Jira applies issue- and field-level security per account. Driven at the pull
// interface against a scripted server so the observer is what B's pull ASKS FOR on the wire.
#[tokio::test]
async fn installing_a_new_account_mid_session_refuses_the_previous_accounts_changelogs() {
    let upd1 = "2026-03-02T09:00:00.000+0000";
    let server = scripted_http_server(vec![
        (
            LISTING.to_string(),
            json_response(200, &listing_page(&[("FS-1", "10001", upd1)])),
        ),
        (
            BULK.to_string(),
            json_response(200, &bulk_page(&[("10001", &["Done-1"])])),
        ),
        // The parity probe's re-fetch agrees with bulk, so no re-resolve and no sticky disable.
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
    ]);

    // Account A is installed. A login attempt for account B begins and stamps its epoch, exactly
    // as jira_connect_impl / jira_oauth_begin_impl do, WITHOUT touching the installed session.
    let js = test_pull_session(5);
    let attempt = {
        let mut g = lock_field(&js.session);
        g.epoch += 1;
        g.epoch
    };

    // A pull under A in that window commits A's histories under the attempt's epoch.
    pull(&js, &server, attempt)
        .await
        .expect("A's pull must deliver");
    assert!(
        lock_field(&js.changelog_cache)
            .as_ref()
            .is_some_and(|c| c.entries.contains_key("10001")),
        "A's pull must have cached FS-1, or the reuse below proves nothing"
    );
    let before = lock_field(&server.requests).len();

    // B's login succeeds through the shared fence: same site, same board, a different account.
    {
        let mut g = lock_field(&js.session);
        commit_if_current(
            &mut g,
            attempt,
            Session::Basic {
                site: "team.atlassian.net".to_string(),
                email: "b".to_string(),
                token: "tb".to_string(),
                account: JiraAccount::default(),
            },
        )
        .expect("nothing superseded B's attempt");
    }
    // B's pull runs under whatever epoch the cell now carries — read, never assumed.
    let b_epoch = lock_field(&js.session).epoch;
    pull(&js, &server, b_epoch)
        .await
        .expect("B's pull must deliver");

    // B must ask the server for FS-1's history: a bulk POST naming 10001, never A's cached copy.
    let raw = lock_field(&server.requests);
    let bulk = raw[before..]
        .iter()
        .find(|r| request_line(r).starts_with(BULK))
        .unwrap_or_else(|| {
            panic!(
                "B's pull must drain the bulk endpoint, not A's cache: {:?}",
                raw[before..]
                    .iter()
                    .map(|r| request_line(r))
                    .collect::<Vec<_>>()
            )
        });
    let body: Value = serde_json::from_str(
        bulk.split("\r\n\r\n")
            .nth(1)
            .expect("the bulk POST has a body"),
    )
    .expect("the bulk body is JSON");
    assert_eq!(body["issueIdsOrKeys"], json!(["10001"]));
}

#[test]
fn cancel_flag_defaults_false_and_toggles() {
    // The contract jira_fetch (reset → false at start) and jira_cancel (→ true) rely on.
    let s = JiraSession::default();
    assert!(!s.cancel.load(Ordering::SeqCst), "default must be false");
    s.cancel.store(true, Ordering::SeqCst);
    assert!(s.cancel.load(Ordering::SeqCst));
    s.cancel.store(false, Ordering::SeqCst);
    assert!(!s.cancel.load(Ordering::SeqCst));
}

#[test]
fn fetch_summary_line_carries_counts_and_timing_only() {
    let line = fetch_summary_line(42, true, 3, 1234);
    assert_eq!(
        line,
        "fetch complete: issues=42 partial=true failed=3 elapsed_ms=1234"
    );
}

#[test]
fn summarize_error_kinds_counts_per_kind_deterministically_and_never_names_a_key() {
    // A systemic collapse (many "auth-failed") must read distinctly from scattered
    // "network-error" flakiness — count per KIND, sorted so output never depends on arrival order.
    let kinds = vec![
        "auth-failed".to_string(),
        "auth-failed".to_string(),
        "network-error".to_string(),
    ];
    let out = summarize_error_kinds(&kinds);
    assert_eq!(
        out, "auth-failed×2, network-error×1",
        "expected auth-failed count of 2 and network-error count of 1"
    );
    // Never issue-key-shaped content (a canonical PROJECT-123 key never appears).
    assert!(
        !valid_issue_key_shaped_substring(&out),
        "summary must never carry a key-shaped token"
    );
    assert_eq!(summarize_error_kinds(&[]), ""); // empty slice → empty string
}

// Test-only helper: true if `s` contains a canonical PROJECT-123-shaped substring, i.e. an
// issue key leaked into a supposedly kinds-only summary.
fn valid_issue_key_shaped_substring(s: &str) -> bool {
    s.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .any(valid_issue_key)
}

#[test]
#[allow(non_snake_case)] // name intentionally echoes the serde-renamed `errorKinds` field
fn bucket_error_kinds_groups_sorted_and_serializes_as_errorKinds_never_a_key() {
    // The JS needs WHICH failure kinds happened, sorted deterministically —
    // same grouping summarize_error_kinds delegates to, just structured instead of a string.
    let kinds = vec![
        "forbidden".to_string(),
        "forbidden".to_string(),
        "network-error on /changelog".to_string(),
    ];
    let out = bucket_error_kinds(&kinds);
    assert_eq!(out.len(), 2, "expected 2 distinct kinds");
    // Sorted by kind (BTreeMap order): "forbidden" < "network-error on /changelog".
    assert_eq!(out[0].kind, "forbidden");
    assert_eq!(out[0].count, 2);
    assert_eq!(out[1].kind, "network-error on /changelog");
    assert_eq!(out[1].count, 1);
    // Serde rename pins the field as `errorKinds`, never the Rust-cased `error_kinds`.
    let result = PullResult {
        issues: vec![],
        partial: true,
        errors: vec![],
        error_kinds: bucket_error_kinds(&kinds),
    };
    let json = serde_json::to_string(&result).unwrap();
    assert!(
        json.contains("\"errorKinds\""),
        "expected camelCase errorKinds field, got: {json}"
    );
    assert!(
        !json.contains("\"error_kinds\""),
        "must not leak the snake_case field name: {json}"
    );
}

#[test]
fn log_lines_never_contain_a_token_or_email() {
    // REDACTION INVARIANT (jira.rs's "the token is NEVER logged" claim): the line builders take
    // only safe scalars, so no sequence of normal calls can emit the credential. Drive them with
    // representative values and assert the sentinel secret/email never appears in any line. This
    // goes RED if a builder is ever changed to interpolate session/PII fields.
    const TOKEN: &str = "ATATT-super-secret-token";
    const EMAIL: &str = "user@example.com";
    let lines = [
        event_line(
            "connect",
            &result_detail(&Err::<ConnectInfo, _>(
                crate::jira::failure::JiraFailure::AuthFailed,
            )),
        ),
        event_line("fetch start", "mode=board board_id=12"),
        fetch_summary_line(100, false, 0, 5000),
        event_line("fields", "ok"),
        event_line("boards", "count=7"),
        event_line("disconnect", "ok"),
    ];
    for line in lines {
        assert!(!line.contains(TOKEN), "log line leaked the token: {line}");
        assert!(!line.contains(EMAIL), "log line leaked the email: {line}");
    }
}
