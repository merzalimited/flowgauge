use super::*;
use crate::http::http_client_with_timeouts;
use crate::jira::listing::build_issue_row;
use crate::jira::pull::FLAG_FIELD_ID;
use crate::jira::test_support::{
    bulk_page, canonical, changelog_route, oauth_request_auth, per_issue_page, too_many_requests,
    BULK, BULK_CREATED_MS, PER_ISSUE_CREATED,
};
use crate::jira::JiraSession;
use crate::sync::lock_field;
use crate::test_support::{json_response, scripted_http_server};
use std::time::Duration;

#[tokio::test]
async fn a_drain_stops_requesting_after_the_batch_that_omitted_a_proven_mover() {
    // 501 ids chunk into two batches, and the WIRE is the observer: fetch_changelog_bulk
    // is driven directly against the scripted server, so no per-issue fallback (and no 501
    // per-issue routes) is involved. Control first: with nothing to prove, a clean empty answer
    // is drained for BOTH batches. Then batch one omits a proven mover, and the drain must
    // return the proof kind having sent NO request for batch two — the half of the per-batch
    // rule a unit test on BulkDrain alone cannot see.
    let ids: Vec<String> = (1..=501).map(|i| format!("{}", 10000 + i)).collect();
    let server = scripted_http_server(vec![(
        BULK.to_string(),
        json_response(200, &bulk_page(&[])),
    )]);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let field_ids = vec!["status".to_string(), "customfield_10021".to_string()];
    let flag = "customfield_10021";

    let no_movers: std::collections::HashSet<String> = std::collections::HashSet::new();
    let out = fetch_changelog_bulk(
        &client,
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        &ids,
        &no_movers,
        &field_ids,
        flag,
        BULK_CREATED_MS,
        &cancel,
    )
    .await;
    assert_eq!(
        out.map(|m| m.len()),
        Ok(0),
        "nothing to prove: an empty answer drains to an empty map"
    );
    let lines = server.request_lines();
    assert_eq!(lines.len(), 2, "two batches, two bulk requests: {lines:?}");
    assert!(
        lines.iter().all(|l| l.as_str() == BULK),
        "only bulk requests: {lines:?}"
    );

    // The first listed id is a proven mover, and the same empty answer now omits it.
    let moved: std::collections::HashSet<String> = [ids[0].clone()].into_iter().collect();
    let out = fetch_changelog_bulk(
        &client,
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        &ids,
        &moved,
        &field_ids,
        flag,
        BULK_CREATED_MS,
        &cancel,
    )
    .await;
    let lines = server.request_lines();
    assert_eq!(
        lines.len(),
        3,
        "batch one was judged broken, so batch two was never requested: {lines:?}"
    );
    assert_eq!(
        out.map(|m| m.len()),
        Err(JiraFailure::ChangelogBulkOmitsMoved)
    );
}
// ---- the shared per-issue resolver, driven directly ---------------------------------------

// The `now_ms` every resolver fixture passes; the per-issue transport keeps `created` verbatim,
// so this only has to be a plausible clock, not the fixture's timestamp.
const RESOLVER_NOW_MS: i64 = 1_772_442_000_000;

fn resolver_targets(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(key, id)| (key.to_string(), id.to_string()))
        .collect()
}

#[tokio::test]
async fn per_issue_resolver_records_a_failed_issue_by_kind_and_never_answers_empty() {
    // Acceptance 2. A failed issue is recorded as a KIND and left OUT of the map: the one thing
    // it must never become is a present-but-empty history, which would ship as an honest
    // "this issue never moved". Expectations below are hand-authored.
    let server = scripted_http_server(vec![
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (changelog_route("FS-2", 0), json_response(500, &json!({}))),
        (
            changelog_route("FS-3", 0),
            json_response(200, &per_issue_page(&["Done-3"], 1)),
        ),
    ]);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let targets = resolver_targets(&[("FS-1", "10001"), ("FS-2", "10002"), ("FS-3", "10003")]);
    let mut ticks: Vec<usize> = Vec::new();

    let (out, kinds) = resolve_changelogs_per_issue(
        &client,
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        "customfield_10021",
        RESOLVER_NOW_MS,
        &cancel,
        "test",
        &targets,
        |done| ticks.push(done),
    )
    .await
    .expect("a single failed issue must not fail the whole resolve");

    let mut keys: Vec<&str> = out.keys().map(|k| k.as_str()).collect();
    keys.sort();
    assert_eq!(
        keys,
        vec!["10001", "10003"],
        "the failed id must be ABSENT, not empty"
    );
    assert_eq!(out["10001"], vec![canonical(PER_ISSUE_CREATED, "Done-1")]);
    assert_eq!(out["10003"], vec![canonical(PER_ISSUE_CREATED, "Done-3")]);
    assert_eq!(kinds, vec!["http-500 on /changelog"]);
    // Progress counts every target it finished with, failed or not — the caller's percentage
    // must reach the end of the list even when an issue could not be resolved.
    assert_eq!(ticks, vec![1, 2, 3]);
}

#[tokio::test]
async fn per_issue_resolver_merges_out_of_order_results_by_issue_id() {
    // Acceptance 2. Results arrive out of order (FS-2 finishes inside FS-1's inter-page PACE
    // gap), so each history set must land under ITS OWN issue id, never under the id of
    // whichever target happened to complete in that slot. Asserted on CONTENT, never on time.
    let server = scripted_http_server(vec![
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1a"], 2)),
        ),
        (
            changelog_route("FS-1", 1),
            json_response(200, &per_issue_page(&["Done-1b"], 2)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2"], 1)),
        ),
    ]);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let targets = resolver_targets(&[("FS-1", "10001"), ("FS-2", "10002")]);
    let mut ticks: Vec<usize> = Vec::new();

    let (out, kinds) = resolve_changelogs_per_issue(
        &client,
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        "customfield_10021",
        RESOLVER_NOW_MS,
        &cancel,
        "test",
        &targets,
        |done| ticks.push(done),
    )
    .await
    .expect("both issues resolve");

    assert!(kinds.is_empty(), "no issue failed, got {kinds:?}");
    assert_eq!(
        out["10001"],
        vec![
            canonical(PER_ISSUE_CREATED, "Done-1a"),
            canonical(PER_ISSUE_CREATED, "Done-1b")
        ],
        "FS-1's two pages, in page order, under FS-1's id"
    );
    assert_eq!(out["10002"], vec![canonical(PER_ISSUE_CREATED, "Done-2")]);
    assert_eq!(ticks, vec![1, 2]);
    // The second page really was asked for, so the two-page drain is what produced the merge.
    assert!(
        server.request_lines().contains(&changelog_route("FS-1", 1)),
        "requests: {:?}",
        server.request_lines()
    );
}

#[tokio::test]
async fn per_issue_resolver_stops_on_cancel_and_reports_no_issue_as_done() {
    // Acceptance 2. A cancel ends the drain: no further page is fetched and — the point of the
    // tick observer — NO issue is reported as done, because a cancelled issue counted as
    // progress would let a half-drained board read as complete.
    let server = scripted_http_server(vec![
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1a"], 2)),
        ),
        (
            changelog_route("FS-1", 1),
            json_response(200, &per_issue_page(&["Done-1b"], 2)),
        ),
        (
            changelog_route("FS-2", 0),
            json_response(200, &per_issue_page(&["Done-2a"], 2)),
        ),
        (
            changelog_route("FS-2", 1),
            json_response(200, &per_issue_page(&["Done-2b"], 2)),
        ),
    ]);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let targets = resolver_targets(&[("FS-1", "10001"), ("FS-2", "10002")]);
    let mut ticks: Vec<usize> = Vec::new();

    // Flip the bit once BOTH first pages have been served: each fetch is then inside its
    // 250 ms inter-page PACE gap, which polls the bit every 100 ms.
    let watcher_requests = std::sync::Arc::clone(&server.requests);
    let watcher_cancel = std::sync::Arc::clone(&cancel);
    let watcher = tokio::spawn(async move {
        tokio::time::timeout(Duration::from_secs(10), async {
            while lock_field(&watcher_requests).len() < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("both first pages were not served within 10 seconds");
        watcher_cancel.store(true, Ordering::SeqCst);
    });

    let result = resolve_changelogs_per_issue(
        &client,
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        "customfield_10021",
        RESOLVER_NOW_MS,
        &cancel,
        "test",
        &targets,
        |done| ticks.push(done),
    )
    .await;
    watcher.await.unwrap();

    assert_eq!(result, Err(JiraFailure::Cancelled));
    assert!(
        ticks.is_empty(),
        "a cancelled issue is not done, got {ticks:?}"
    );
    let lines = server.request_lines();
    assert!(
        !lines.iter().any(|line| line.ends_with("startAt=1")),
        "no second page may be fetched after the cancel: {lines:?}"
    );
}

// An issue still throttled once its retries are spent is recorded by a kind that carries
// the wait, so the page can say how long to wait before refreshing. Time is paused so the backoffs
// pass at once, and the client has no timeouts because a paused clock jumps to the next pending
// timer while a request awaits the real loopback server.
#[tokio::test(start_paused = true)]
async fn per_issue_resolver_records_a_throttled_issue_by_a_kind_carrying_the_wait() {
    let server = scripted_http_server(vec![
        (
            changelog_route("FS-1", 0),
            json_response(200, &per_issue_page(&["Done-1"], 1)),
        ),
        (
            changelog_route("FS-2", 0),
            too_many_requests("jira-burst-based", 30),
        ),
    ]);
    let cancel = AtomicBool::new(false);
    let targets = resolver_targets(&[("FS-1", "10001"), ("FS-2", "10002")]);

    let (out, kinds) = resolve_changelogs_per_issue(
        &reqwest::Client::new(),
        &server.base,
        &RequestAuth::Fixed("Basic test-only".into()),
        "customfield_10021",
        RESOLVER_NOW_MS,
        &cancel,
        "test",
        &targets,
        |_| {},
    )
    .await
    .expect("a throttled issue must not fail the whole resolve");

    assert_eq!(out.keys().collect::<Vec<_>>(), vec!["10001"]);
    assert_eq!(kinds, vec!["throttled on /changelog retry=30"]);
}

#[tokio::test]
async fn per_issue_resolver_stops_the_whole_drain_when_the_shared_pool_is_spent() {
    // Every issue answers the shared-pool refusal, and there are three times as many
    // issues as the drain keeps in flight. The first refusal must end the drain: no issue is
    // reported as done and none is started beyond the window already in flight, where recording
    // it as one failed issue would send a request per issue to an allowance that is spent.
    let server = scripted_http_server(vec![(
        "GET /rest/api/3/issue/".to_string(),
        too_many_requests("jira-quota-global-based", 1200),
    )]);
    let (_session, auth) = oauth_request_auth();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let targets: Vec<(String, String)> = (1..=3 * CHANGELOG_CONCURRENCY)
        .map(|i| (format!("FS-{i}"), format!("{}", 10000 + i)))
        .collect();
    let mut ticks: Vec<usize> = Vec::new();

    let result = resolve_changelogs_per_issue(
        &client,
        &server.base,
        &auth,
        "customfield_10021",
        RESOLVER_NOW_MS,
        &cancel,
        "test",
        &targets,
        |done| ticks.push(done),
    )
    .await;

    assert_eq!(
        result,
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/changelog",
            reset: Some(1200),
        })
    );
    assert!(
        ticks.is_empty(),
        "a stopped issue is not done, got {ticks:?}"
    );
    let lines = server.request_lines();
    assert!(
        lines.len() <= CHANGELOG_CONCURRENCY,
        "no issue may start after the refusal: {lines:?}"
    );
}

#[test]
fn keep_item_keeps_status_and_flag_drops_noise() {
    assert!(keep_item(&json!({ "field": "status" }), FLAG_FIELD_ID));
    assert!(keep_item(
        &json!({ "fieldId": FLAG_FIELD_ID }),
        FLAG_FIELD_ID
    )); // flag by stable id
    assert!(keep_item(&json!({ "field": "Flagged" }), FLAG_FIELD_ID)); // flag by label (case-insensitive)
    assert!(!keep_item(
        &json!({ "field": "description" }),
        FLAG_FIELD_ID
    ));
    assert!(!keep_item(&json!({ "field": "assignee" }), FLAG_FIELD_ID));
    assert!(!keep_item(&json!({}), FLAG_FIELD_ID));
}

#[test]
fn keep_item_uses_the_resolved_flag_field_id_not_the_hardcoded_default() {
    // The portability fix: keep_item filters by the RESOLVED tenant id, so a board whose Flagged
    // field is re-provisioned (customfield_10300) AND whose changelog label is renamed/localized
    // (NOT 'flag'-prefixed) still keeps its flag history — the historical-blocked-time path used
    // to hardcode customfield_10021 and silently drop it.
    let resolved = "customfield_10300";
    let localized_flag = json!({ "fieldId": "customfield_10300", "field": "Markiert" });
    assert!(
        keep_item(&localized_flag, resolved),
        "resolved id must be kept even with a non-'flag' label"
    );
    // status is always kept regardless of which flag id is resolved.
    assert!(keep_item(&json!({ "field": "status" }), resolved));
    // A different field id that is neither the resolved id nor 'flag'-labelled is dropped (noise).
    assert!(!keep_item(
        &json!({ "fieldId": "customfield_99999", "field": "description" }),
        resolved
    ));
    // With the resolved id in effect, the OLD hardcoded default is no longer special unless its
    // label is flag-like — proves the match keys on the passed id, not FLAG_FIELD_ID.
    assert!(!keep_item(
        &json!({ "fieldId": FLAG_FIELD_ID, "field": "description" }),
        resolved
    ));
}

#[test]
fn flag_id_mismatches_counts_only_label_matched_items_under_a_different_field_id() {
    // The label branch of is_flag_item is the net for a wrongly resolved Flagged id; an
    // item it caught whose fieldId is NOT the resolved id is the direct evidence. Counted per
    // issue and per item, over the canonical histories build_history emits. Hand-authored.
    let resolved = "customfield_10300";
    let history =
        |items: Vec<Value>| json!({ "created": "2026-03-01T09:00:00.000+0100", "items": items });
    let label_only = json!({ "field": "Flagged", "fieldId": "customfield_99999", "fromString": Value::Null, "toString": "Impediment" });
    let by_id = json!({ "field": "Markiert", "fieldId": resolved, "fromString": Value::Null, "toString": "Impediment" });
    let status = json!({ "field": "status", "fieldId": "status", "fromString": "To Do", "toString": "Done" });
    let mut histories: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();

    // Resolved-id items and status items are what a correctly resolved tenant looks like, and a
    // label-only item with NO fieldId carries no evidence about the id, so it never counts.
    let no_id = json!({ "field": "Flagged", "fromString": Value::Null, "toString": "Impediment" });
    histories.insert(
        "10001".into(),
        vec![history(vec![by_id.clone(), status.clone(), no_id])],
    );
    assert_eq!(flag_id_mismatches(&histories, resolved), (0, 0));

    // One issue carrying two label-only items across two histories: one issue, two items.
    histories.insert(
        "10002".into(),
        vec![
            history(vec![label_only.clone(), status.clone()]),
            history(vec![label_only.clone()]),
        ],
    );
    assert_eq!(flag_id_mismatches(&histories, resolved), (1, 2));

    // A second issue with one more: two issues, three items. The clean issue never counts.
    histories.insert("10003".into(), vec![history(vec![label_only, by_id])]);
    assert_eq!(flag_id_mismatches(&histories, resolved), (2, 3));
}

#[test]
fn flag_predicate_conforms_to_shared_fixture() {
    // Single-source binding: this fixture is ALSO asserted from JS (jiraIsFlagItem) in
    // scripts/lib/live-issue-mapping.test.mjs. Both runtimes must agree on every case, or the
    // predicate has drifted again (the original bug this slice fixes).
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/flag_predicate_conformance.json"
    ))
    .expect("fixture must parse");
    let resolved = fixture["resolvedFlagField"].as_str().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let item = &case["item"];
        let expected = case["isFlag"].as_bool().unwrap();
        let note = case["note"].as_str().unwrap();
        assert_eq!(is_flag_item(item, resolved), expected, "case: {note}");
    }
    // Fused-responsibility pin: status is transport for keep_item, NOT a flag match.
    assert!(keep_item(&json!({ "field": "status" }), resolved));
    assert!(!is_flag_item(&json!({ "field": "status" }), resolved));
}

#[test]
fn changelog_created_conforms_to_shared_fixture() {
    // The invariant: every history that reaches the JS carries a `created` the JS date parser
    // can read, or its issue is NAMED as failed. Cases are hand-authored to the shapes Jira
    // returns (see docs/FIXTURES.md), never captured from this implementation's own output.
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/changelog_created_conformance.json"
    ))
    .expect("fixture must parse");
    let now = fixture["nowMs"].as_i64().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let note = case["note"].as_str().unwrap();
        let got = normalize_history_created(&case["created"], now);
        match case["expectIso"].as_str() {
            Some(iso) => assert_eq!(got, Ok(Value::String(iso.to_string())), "case: {note}"),
            None => assert_eq!(got, Err(JiraFailure::ChangelogBadTimestamp), "case: {note}"),
        }
    }
}

#[test]
fn bulk_and_per_issue_parsers_agree_across_forced_pagination() {
    // The two changelog transports must yield the SAME canonical histories. The fixture forces
    // a small-page bulk sequence so one issue's histories land on two pages with another issue
    // interleaved between them — the measured real shape (bulk sorts by changelog date AND
    // issue id). Both halves are asserted against a HAND-AUTHORED expectation, not merely
    // against each other: two parsers sharing one bug agree and prove nothing.
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/changelog_bulk_parity.json"
    ))
    .expect("fixture must parse");
    let now = fixture["nowMs"].as_i64().unwrap();
    let flag = fixture["flagField"].as_str().unwrap();
    let issues = fixture["issues"].as_array().unwrap();

    // 1) Per-issue path: every page of an issue's /changelog feed, in order.
    let mut per_issue: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    for issue in issues {
        let (key, id) = (
            issue["key"].as_str().unwrap(),
            issue["issueId"].as_str().unwrap(),
        );
        let note = issue["note"].as_str().unwrap();
        let got = per_issue.entry(id.to_string()).or_default();
        for page in fixture["perIssuePages"][key].as_array().unwrap() {
            collect_per_issue_page(page, flag, now, got).expect("page must parse");
        }
        assert_eq!(
            &Value::Array(got.clone()),
            &fixture["expected"][key],
            "per-issue {key}: {note}"
        );
    }

    // 2) Bulk path: drain the ordered pages by following nextPageToken to exhaustion.
    let mut bulk: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    let pages = fixture["bulkPages"].as_array().unwrap();
    for (i, page) in pages.iter().enumerate() {
        let token = flatten_bulk_page(page, flag, now, &mut bulk).expect("page must parse");
        // The last page ends the drain; every earlier one must hand on a cursor.
        assert_eq!(
            token.is_some(),
            i + 1 < pages.len(),
            "nextPageToken on bulk page {i}"
        );
    }
    for issue in issues {
        let (key, id) = (
            issue["key"].as_str().unwrap(),
            issue["issueId"].as_str().unwrap(),
        );
        let got = bulk.get(id).cloned().unwrap_or_default();
        assert_eq!(
            Value::Array(got),
            fixture["expected"][key],
            "bulk {key} (issueId {id})"
        );
    }

    // 3) …and the two transports agree with each other, keyed the way the caller will join them.
    assert_eq!(bulk, per_issue);
}

#[test]
fn probe_verdict_fails_loud_on_mismatch_but_rechecks_a_concurrent_update() {
    // The parity probe's whole decision, driven from a fixture whose two halves are
    // INDEPENDENTLY hand-authored in their own raw wire shape and parsed here by the REAL
    // production parsers. Building both halves from one helper is exactly how an earlier
    // attempt at this probe unit-tested green while its comparison could never have agreed on
    // a live pull, so the shapes are kept apart on purpose: bulk `created` is epoch ms, the
    // per-issue twin is the offset-bearing string production actually returns. The recheck
    // half is a THIRD raw page in the bulk shape, parsed by the bulk parser, because that is
    // what the probe re-fetches: like against like, never a timestamp across transports.
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/changelog_probe_parity.json"
    ))
    .expect("fixture must parse");
    let now = fixture["nowMs"].as_i64().unwrap();
    let flag = fixture["flagField"].as_str().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let note = case["note"].as_str().unwrap();
        let id = case["issueId"].as_str().unwrap();

        let mut drained: std::collections::HashMap<String, Vec<Value>> =
            std::collections::HashMap::new();
        flatten_bulk_page(&case["bulkPage"], flag, now, &mut drained).expect("bulk page parses");
        let bulk = drained.remove(id).unwrap_or_default();
        let mut per_issue: Vec<Value> = Vec::new();
        collect_per_issue_page(&case["perIssuePage"], flag, now, &mut per_issue)
            .expect("per-issue page parses");
        // The fresh bulk re-fetch, where the case supplies one. `remove(id)` and NOT
        // `unwrap_or_default()`: an id the re-fetch page did not answer for must stay None,
        // exactly the Option production's map lookup yields, or the absent case below would be
        // read as an empty changelog.
        let recheck: Option<Vec<Value>> = case.get("bulkRecheckPage").and_then(|page| {
            let mut refetched: std::collections::HashMap<String, Vec<Value>> =
                std::collections::HashMap::new();
            flatten_bulk_page(page, flag, now, &mut refetched).expect("bulk recheck page parses");
            refetched.remove(id)
        });

        // Fixture-integrity guard, and the reason the Agree cases mean anything: the two halves
        // must still RENDER `created` differently after parsing. Normalising the per-issue half
        // to UTC-Z would make every case pass even with a `created` comparison restored. The
        // recheck is a BULK page, so it renders like its bulk twin — that is the whole point of
        // rechecking through the same transport.
        for h in bulk.iter().chain(recheck.iter().flatten()) {
            assert!(
                h["created"].as_str().unwrap().ends_with('Z'),
                "bulk created: {note}"
            );
        }
        for h in &per_issue {
            assert!(
                h["created"].as_str().unwrap().ends_with("+0100"),
                "per-issue created: {note}"
            );
        }

        let expected = match case["verdict"].as_str().unwrap() {
            "Agree" => ProbeVerdict::Agree,
            "ConcurrentUpdate" => ProbeVerdict::ConcurrentUpdate,
            "Mismatch" => ProbeVerdict::Mismatch,
            other => panic!("unknown verdict {other} in case: {note}"),
        };
        let got = probe_verdict(&bulk, &per_issue, recheck.as_deref());
        assert_eq!(got, expected, "case: {note}");
    }
}

#[test]
fn probe_sample_prefers_flagged_and_churn_and_excludes_already_resolved() {
    // Who the parity probe is allowed to re-fetch, and in what order. Every expectation below is
    // derived from the RULE it names, not from a run of probe_sample: the sample decides whether
    // a silently broken bulk response is ever noticed, so a test that merely records today's
    // output would ratify a sample that can never see the failure.
    let updated = || json!("2026-03-01T09:00:00.000+0000");
    // The two listing facts the rules read; flatten_fields writes both on every listed issue.
    let row = |id: &str, flagged: bool, upd: Value| {
        (
            format!("FS-{id}"),
            id.to_string(),
            json!({ "flagged": flagged, "updated": upd }),
        )
    };
    // Only the COUNT of a bulk-answered issue's histories is churn, so their content is irrelevant.
    let answered = |pairs: &[(&str, usize)]| -> std::collections::HashMap<String, Vec<Value>> {
        pairs
            .iter()
            .map(|(id, n)| (id.to_string(), vec![json!({}); *n]))
            .collect()
    };

    let listed = vec![
        row("10001", true, updated()),   // flagged, LOWEST churn
        row("10002", false, updated()),  // highest churn of the unflagged
        row("10003", false, updated()),  // ties 10004 on churn, lower id
        row("10004", false, updated()),  // ties 10003 on churn, higher id
        row("10005", true, updated()),   // cache hit: bulk never answered for it
        row("10006", true, updated()),   // absent-resolved per issue: same
        row("10007", true, Value::Null), // bulk-answered, but no usable listing `updated`
    ];
    let bulk = answered(&[
        ("10001", 1),
        ("10002", 9),
        ("10003", 5),
        ("10004", 5),
        ("10007", 12),
    ]);
    let got = probe_sample(&listed, &bulk);

    assert!(
        !got.contains(&"10005".to_string()),
        "a cache HIT is never sampled: its histories did not come from this pull's bulk response"
    );
    assert!(
        !got.contains(&"10006".to_string()),
        "an issue the absent-resolver already fetched PER ISSUE is never sampled: comparing the \
             per-issue feed with itself always agrees"
    );
    assert!(
        !got.contains(&"10007".to_string()),
        "an issue with no usable listing `updated` is never sampled (see probe_sample: a \
             leftover narrowing of the population, never a case the probe cannot adjudicate)"
    );
    assert_eq!(
        got.len(),
        3,
        "the sample is 3 while the bulk-answered set holds a flagged issue"
    );
    assert_eq!(
        got,
        vec![
            "10001".to_string(),
            "10002".to_string(),
            "10003".to_string()
        ],
        "flagged outranks a higher-churn unflagged issue, churn orders the rest, and the id \
             breaks a churn tie (10003 in, equal-churn 10004 out)"
    );
    assert_eq!(
        probe_sample(&listed, &bulk),
        got,
        "selection is deterministic across calls"
    );

    // The exclusions are not merely the size cut: a listing whose ONLY candidates are excluded
    // yields nothing at all, so no probe request is issued for them.
    let excluded_only = vec![listed[4].clone(), listed[5].clone(), listed[6].clone()];
    assert!(
        probe_sample(&excluded_only, &bulk).is_empty(),
        "cache hits, per-issue resolutions and unusable-`updated` issues leave an EMPTY sample"
    );

    // A fully-cached pull issues no bulk request at all → nothing to probe.
    assert!(
        probe_sample(&listed, &std::collections::HashMap::new()).is_empty(),
        "an empty bulk-answered set yields an empty sample: the probe no-ops"
    );

    // Escalation: 12 unflagged bulk-answered issues, churn descending with the id, plus a FLAGGED
    // issue bulk never answered for. The flagged listing entry must not suppress the escalation —
    // scoping the trigger to the whole listing is exactly how the case it exists for would be missed.
    let mut wide: Vec<(String, String, Value)> = (1..=12)
        .map(|i| row(&format!("2{i:04}"), false, updated()))
        .collect();
    wide.push(row("20099", true, updated()));
    let wide_bulk: std::collections::HashMap<String, Vec<Value>> = (1..=12)
        .map(|i| (format!("2{i:04}"), vec![json!({}); 13 - i]))
        .collect();
    let widened = probe_sample(&wide, &wide_bulk);
    assert_eq!(
        widened,
        (1..=10)
            .map(|i| format!("2{i:04}"))
            .collect::<Vec<String>>(),
        "with ZERO flagged issues in the BULK-ANSWERED set the sample widens to 10, still in \
             churn order — the only case where no flagged issue can be sampled at all"
    );
    // Same facts, listing order reversed: the order is total, so the same pull samples the same
    // issues however the listing arrived.
    let mut reversed = wide.clone();
    reversed.reverse();
    assert_eq!(
        probe_sample(&reversed, &wide_bulk),
        widened,
        "selection is order-independent"
    );
}

#[test]
fn a_volunteered_id_from_another_batch_cannot_append_to_it() {
    // The cross-batch twin of the overwrite retain_requested already stops. A bulk response may
    // carry ids we never asked it for, and flatten_bulk_page APPENDS (one issue's histories
    // legitimately span pages of the SAME batch) — so a batch-2 response volunteering a batch-1
    // id would push a SECOND copy of that id's histories: duplicated transitions, double-counted
    // dwell, silently. A gate over the whole request waves it through, because the volunteered
    // id IS one we requested, just not here. Expectations are HAND-AUTHORED canonical histories,
    // not a re-run of the parser.
    let now = 1_772_442_000_000_i64; // fixed clock: the accept-window must not depend on wall time
    let flag = "customfield_10021";
    let raw = |created: &str, to: &str| {
        json!({
            "created": created,
            "items": [{ "field": "status", "fromString": "To Do", "toString": to }],
        })
    };
    let canonical = |created: &str, to: &str| {
        json!({
            "created": created,
            "author": { "displayName": Value::Null },
            "items": [{ "field": "status", "fieldId": Value::Null, "fromString": "To Do", "toString": to }],
        })
    };
    let batch_one = ["10001".to_string(), "10002".to_string()];
    let batch_two = ["10003".to_string()];
    let no_movers: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut drain = BulkDrain::default();

    // Batch 1, page 1: 10001's first transition alongside 10002's only one.
    assert_eq!(
        drain.page(&json!({ "issueChangeLogs": [
            { "issueId": "10001", "changeHistories": [raw("2026-03-01T09:00:00.000+0000", "In Progress")] },
            { "issueId": "10002", "changeHistories": [raw("2026-03-01T10:00:00.000+0000", "In Progress")] },
        ], "nextPageToken": "p2" }), flag, now),
        Ok(Some("p2".to_string()))
    );
    // …page 2: 10001 again. This WITHIN-batch append is the behaviour the append exists for and
    // must survive the per-batch split.
    assert_eq!(
        drain.page(&json!({ "issueChangeLogs": [
            { "issueId": "10001", "changeHistories": [raw("2026-03-02T09:00:00.000+0000", "Done")] },
        ] }), flag, now),
        Ok(None)
    );
    drain
        .end_batch(&batch_one, &no_movers)
        .expect("no proven mover was omitted");

    // Batch 2 answers its own id AND volunteers 10001, which belongs to the batch already merged.
    assert_eq!(
        drain.page(&json!({ "issueChangeLogs": [
            { "issueId": "10003", "changeHistories": [raw("2026-03-03T09:00:00.000+0000", "In Progress")] },
            { "issueId": "10001", "changeHistories": [raw("2026-03-02T09:00:00.000+0000", "Done")] },
        ] }), flag, now),
        Ok(None)
    );
    drain
        .end_batch(&batch_two, &no_movers)
        .expect("no proven mover was omitted");

    let out = drain.finish();
    assert_eq!(
        out.get("10001"),
        Some(&vec![
            canonical("2026-03-01T09:00:00.000+0000", "In Progress"),
            canonical("2026-03-02T09:00:00.000+0000", "Done"),
        ]),
        "10001 keeps exactly its OWN batch's two pages, in page order, with nothing appended"
    );
    // The volunteered entry corrupts neither the batch that answered honestly nor the one that
    // carried it, and the gate only ever DROPS — it never invents a fourth id.
    assert_eq!(
        out.get("10002"),
        Some(&vec![canonical(
            "2026-03-01T10:00:00.000+0000",
            "In Progress"
        )])
    );
    assert_eq!(
        out.get("10003"),
        Some(&vec![canonical(
            "2026-03-03T09:00:00.000+0000",
            "In Progress"
        )])
    );
    assert_eq!(out.len(), 3);
}

#[test]
fn a_batch_omitting_a_proven_mover_fails_at_its_own_boundary() {
    // The listing proves some issues moved (see moved_since_creation), and a working
    // bulk endpoint filtered on `status` cannot omit one of them — so a batch whose answer
    // leaves such an id out is broken, judged at ITS OWN boundary rather than over the whole
    // drain, and nothing from it merges. Present with an EMPTY history is an answer (absent_ids'
    // contract) and never a proof. Canonical expectations are HAND-AUTHORED, as in the
    // neighbouring test.
    let now = 1_772_442_000_000_i64;
    let flag = "customfield_10021";
    let raw = |created: &str, to: &str| {
        json!({
            "created": created,
            "items": [{ "field": "status", "fromString": "To Do", "toString": to }],
        })
    };
    let canonical = |created: &str, to: &str| {
        json!({
            "created": created,
            "author": { "displayName": Value::Null },
            "items": [{ "field": "status", "fieldId": Value::Null, "fromString": "To Do", "toString": to }],
        })
    };
    let batch_one = ["10001".to_string(), "10002".to_string()];
    let batch_two = ["10003".to_string(), "10004".to_string()];
    let moved: std::collections::HashSet<String> = ["10001".to_string(), "10003".to_string()]
        .into_iter()
        .collect();

    let mut drain = BulkDrain::default();
    // Batch 1 answers for both of its ids, the proven mover included: passes and merges.
    assert_eq!(
        drain.page(&json!({ "issueChangeLogs": [
            { "issueId": "10001", "changeHistories": [raw("2026-03-01T09:00:00.000+0000", "Done")] },
            { "issueId": "10002", "changeHistories": [raw("2026-03-01T10:00:00.000+0000", "In Progress")] },
        ] }), flag, now),
        Ok(None)
    );
    assert_eq!(drain.end_batch(&batch_one, &moved), Ok(()));
    // Batch 2 answers for nobody although 10003 is a proven mover: the batch is broken.
    assert_eq!(
        drain.page(&json!({ "issueChangeLogs": [] }), flag, now),
        Ok(None)
    );
    assert_eq!(
        drain.end_batch(&batch_two, &moved),
        Err(1),
        "one omitted proven mover, counted"
    );
    // What was merged before the proof is intact and nothing from the broken batch joined it.
    let out = drain.finish();
    let mut ids: Vec<&String> = out.keys().collect();
    ids.sort();
    assert_eq!(ids, vec!["10001", "10002"]);
    assert_eq!(
        out.get("10001"),
        Some(&vec![canonical("2026-03-01T09:00:00.000+0000", "Done")])
    );

    // The same batch 2 with 10003 answered EMPTY and 10004 (never moved) absent is a clean
    // batch: an explicitly empty history is an answer, and an absent never-moved id is an
    // ordinary absence for the per-issue resolver.
    let mut clean = BulkDrain::default();
    assert_eq!(
        clean.page(
            &json!({ "issueChangeLogs": [{ "issueId": "10003", "changeHistories": [] }] }),
            flag,
            now
        ),
        Ok(None)
    );
    assert_eq!(clean.end_batch(&batch_two, &moved), Ok(()));
    let out = clean.finish();
    assert_eq!(
        out.get("10003"),
        Some(&Vec::new()),
        "present-but-empty merges as an answer"
    );
    assert!(
        !out.contains_key("10004"),
        "an absent never-moved id stays absent for the resolver"
    );
}

#[test]
fn a_malformed_changelog_page_fails_loudly_in_both_transports() {
    // What a wrong answer costs: a page whose history field can't be read yields NO histories,
    // and an issue with no histories reads to every consumer as one that NEVER MOVED — cycle,
    // wait, active time and flow efficiency are all computed off transitions. Nothing downstream
    // can tell that apart from the truth (absent_ids calls it answered, build_issue_row emits
    // it, `partial` stays false), so the only honest place to notice is here
    // (see docs/ARCHITECTURE.md).
    let now = 1_772_442_000_000_i64; // fixed clock: the accept-window must not depend on wall time
    let flag = "customfield_10021";
    let real_history = json!({
        "created": "2026-03-01T09:00:00.000+0000",
        "items": [{ "field": "status", "fromString": "To Do", "toString": "In Progress" }],
    });

    // 1) BULK: an entry whose changeHistories is missing / null / not an array is a page-level
    // Err, exactly like the two sibling shape checks around it.
    let bulk_page = |entry: Value| json!({ "issueChangeLogs": [entry] });
    for (note, entry) in [
        ("missing changeHistories", json!({ "issueId": "10001" })),
        (
            "null changeHistories",
            json!({ "issueId": "10001", "changeHistories": Value::Null }),
        ),
        (
            "non-array changeHistories",
            json!({ "issueId": "10001", "changeHistories": "nope" }),
        ),
    ] {
        let mut out: std::collections::HashMap<String, Vec<Value>> =
            std::collections::HashMap::new();
        assert_eq!(
            flatten_bulk_page(&bulk_page(entry), flag, now, &mut out),
            Err(JiraFailure::ChangelogBulkShape),
            "bulk: {note} must fail the page, never answer empty"
        );
    }
    // …while an EXPLICITLY EMPTY array is a legitimate answer: that distinction is what makes
    // present-but-empty honest rather than unknown, and absent_ids rests on it.
    let mut out: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    let page = json!({ "issueChangeLogs": [
        { "issueId": "10001", "changeHistories": [] },
        { "issueId": "10002", "changeHistories": [real_history.clone()] },
    ] });
    assert_eq!(flatten_bulk_page(&page, flag, now, &mut out), Ok(None));
    assert_eq!(
        out.get("10001"),
        Some(&vec![]),
        "an empty array is a PRESENT, empty answer"
    );
    assert!(
        absent_ids(&["10001".to_string()], &out).is_empty(),
        "…so it is not absent"
    );
    assert_eq!(out.get("10002").map(|h| h.len()), Some(1));

    // 2) PER-ISSUE twin: the same rule on `values`, under its own kind so the diagnostic line
    // can tell the two transports apart. This path drains by page size read from the SAME field,
    // so a lenient read would end the drain at zero and ship the issue empty.
    for (note, page) in [
        ("missing values", json!({ "isLast": true })),
        ("null values", json!({ "values": Value::Null })),
        ("non-array values", json!({ "values": "nope" })),
    ] {
        let mut got: Vec<Value> = Vec::new();
        assert_eq!(
            collect_per_issue_page(&page, flag, now, &mut got),
            Err(JiraFailure::ChangelogPageShape),
            "per-issue: {note} must fail the issue, never answer empty"
        );
        assert!(got.is_empty(), "per-issue: {note} must append nothing");
    }
    // An empty page is legitimate here too — it is how the drain terminates normally.
    let mut got: Vec<Value> = Vec::new();
    assert_eq!(
        collect_per_issue_page(&json!({ "values": [] }), flag, now, &mut got),
        Ok(())
    );
    assert!(got.is_empty());
    assert_eq!(
        collect_per_issue_page(&json!({ "values": [real_history] }), flag, now, &mut got),
        Ok(())
    );
    assert_eq!(got.len(), 1, "a real history still lands");
}

#[test]
fn absent_set_never_defaults_to_empty_and_ignores_unrequested_ids() {
    // The two pure seams the bulk-first changelog phase rests on. Together they make the
    // corruption from shipping an unknown changelog as an empty one
    // unrepresentable: absent_ids decides what still has to be resolved, build_issue_row
    // refuses to build a row without an answer.
    let h =
        |s: &str| json!({ "created": s, "author": { "displayName": Value::Null }, "items": [] });
    let mut bulk: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    bulk.insert("10002".into(), vec![h("2026-01-02T00:00:00.000Z")]); // answered, has history
    bulk.insert("10003".into(), vec![]); // answered, honestly empty
    bulk.insert("99999".into(), vec![h("2026-01-03T00:00:00.000Z")]); // never requested
    let requested = vec![
        "10001".to_string(),
        "10002".to_string(),
        "10003".to_string(),
        "10004".to_string(),
    ];
    let absent = absent_ids(&requested, &bulk);

    // A requested id the response never mentioned is absent — the caller MUST resolve it.
    assert!(absent.contains(&"10001".to_string()));
    // An answered id with histories is not absent (re-fetching it would double the work).
    assert!(!absent.contains(&"10002".to_string()));
    // An answered id with an EMPTY vec is not absent either: present-but-empty is an honest
    // "this issue has no changelog", and only a genuinely missing id is unknown.
    assert!(!absent.contains(&"10003".to_string()));
    // An id the response volunteered but we never asked for is never in the absent set, and
    // cannot mask 10001/10004, which are genuinely absent alongside it.
    assert!(!absent.contains(&"99999".to_string()));
    // Requested order preserved, so the resolution runs in listing order.
    assert_eq!(absent, vec!["10001".to_string(), "10004".to_string()]);

    // …but absent_ids only decides what to RESOLVE; the volunteered id is still in the batch's
    // map, so retain_requested is what keeps it out of the whole-request one.
    let kept = retain_requested(bulk.clone(), &requested);
    assert!(
        !kept.contains_key("99999"),
        "an unrequested id is dropped before the merge"
    );
    assert_eq!(
        kept.get("10002"),
        bulk.get("10002"),
        "a requested id survives unchanged"
    );
    // It only ever DROPS: an id we requested but the response never answered for stays absent,
    // so the absent/failed accounting downstream is untouched (fabricating an entry here would
    // ship exactly the empty changelog absent_ids exists to prevent).
    assert!(!kept.contains_key("10001"));
    assert_eq!(absent_ids(&requested, &kept), absent);

    // The failure this gate exists for, downstream of its live call site (BulkDrain::end_batch):
    // `resolved` already holds this pull's CACHE HITS when the fetched map merges in, and
    // HashMap::extend OVERWRITES on collision — so an unrequested "10009" carrying an empty vec
    // would replace a complete cached history with nothing, and that issue would ship as "never
    // moved" with no error naming it.
    let hit = vec![h("2026-01-01T00:00:00.000Z")];
    let mut fetched: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    fetched.insert("10009".into(), vec![]); // never requested: this pull served 10009 from cache
    fetched.insert("10002".into(), vec![h("2026-01-02T00:00:00.000Z")]);
    let mut resolved: std::collections::HashMap<String, Vec<Value>> =
        std::collections::HashMap::new();
    resolved.insert("10009".into(), hit.clone());
    resolved.extend(retain_requested(fetched, &requested));
    assert_eq!(
        resolved.get("10009"),
        Some(&hit),
        "a cache hit survives an unrequested collision"
    );
    assert_eq!(
        resolved.get("10002").map(|v| v.len()),
        Some(1),
        "…and the requested answer merges"
    );

    let fields = json!({ "summary": "S" });
    // No answer in → no row out. This is the type-level half: there is no arm that turns an
    // unknown changelog into an empty one, so the caller is forced to name the issue failed.
    assert!(build_issue_row("FS-1", &fields, None).is_none());
    // An honestly-empty changelog IS emitted, with an empty histories array.
    let row = build_issue_row("FS-1", &fields, Some(&vec![])).expect("empty history still ships");
    assert_eq!(row["key"], json!("FS-1"));
    assert_eq!(row["fields"], fields);
    assert_eq!(row["changelog"]["histories"], json!([]));
    // …and a non-empty one carries its histories through unchanged.
    let hs = vec![h("2026-01-02T00:00:00.000Z")];
    let row = build_issue_row("FS-2", &fields, Some(&hs)).expect("histories must ship");
    assert_eq!(row["changelog"]["histories"], Value::Array(hs));
}

// The sticky bulk disable's whole rule, pure and total. jira_connect_impl and
// jira_oauth_select_site_impl REPLACE the session by bumping the epoch and never route through
// jira_disconnect, so a disable scoped to the process rather than to the epoch it judged would
// hold a HEALTHY tenant at the per-issue baseline for the life of the process, with nothing
// naming why. Expectations come from the rule — in force for the judged epoch and no other —
// never from a run of the seam.
#[test]
fn bulk_disable_is_scoped_to_the_epoch_it_judged() {
    // The real field on a fresh session, not merely a literal None: a default that arrived
    // pre-judged would disable bulk before any probe had run.
    let js = JiraSession::default();
    assert!(
        !bulk_disabled_for(*lock_field(&js.bulk_disabled_epoch), 0),
        "an unjudged session must use the bulk path"
    );
    assert!(
        !bulk_disabled_for(None, 7),
        "…at any epoch, since nothing has been judged"
    );

    // A pull under the epoch the probe alarmed on takes the per-issue baseline: that stickiness
    // is what stops a broken tenant paying a drain, a probe AND a full re-pull every pull.
    assert!(
        bulk_disabled_for(Some(7), 7),
        "the judged epoch stays disabled"
    );

    // A DIFFERENT epoch is a different credential in force (every connect / OAuth site select /
    // disconnect bumps it), so tenant B is never punished for tenant A's verdict.
    assert!(
        !bulk_disabled_for(Some(7), 8),
        "a bumped epoch re-enables bulk with no reset to remember"
    );
    assert!(
        !bulk_disabled_for(Some(8), 7),
        "…and a verdict recorded past this pull's epoch never applies to it"
    );
}
