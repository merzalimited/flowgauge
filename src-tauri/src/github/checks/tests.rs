use super::*;
use crate::diagnostics::event_line;
use crate::github::project::{
    cancel_project_pull, project_ci_fetch_impl, project_fetch_impl, project_merged_fetch_impl,
};
use crate::github::sign_in::disconnect_impl;
use crate::github::test_support::{
    batch_pull, budget_exhausted, check_runs, check_runs_line, ci_cache_body, ci_cache_in, ci_kind,
    ci_of, client, commits, connected_session, counted, every_grant, expected_ci, expected_read,
    fetch_project, fetch_project_with, has_tokens, installations_body, installations_line,
    json_response_with_header, more, no_check_runs, no_limit_wait, no_statuses, ok, on_pr110,
    other_entry, page2_item, pending_ids, pr502_runs_answer, project_answers, project_fixture,
    queued_http_server, rate_limited, read_count, read_json, read_pr110, read_until_exhausted,
    request_lines, rest_ci_reads, retry_answers, retry_with, reverts_of, runs, runs_line,
    serve_in_order, sign_in_again, staged_ci_detail, statuses, statuses_line, with_entry,
    without_ci, write_json, AnswerEdit, INSTALLATIONS_ANSWER, LOGIN, OID_110, PR110_ANSWER,
    PR81_ANSWER, PROJECT_REF, REPO, RESET, RESET_S, TOKEN,
};
use crate::github::{ci_retry_detail, drop_current, start_project_pull};
use crate::test_support::{json_response, TempDir, ThreadLogCapture};
use crate::time::iso_utc_from_epoch_ms;
use serde_json::json;
use std::time::SystemTime;

// A clock a test drives. Written here rather than in checks.rs, which the fixed-host guard reads
// only up to its first test-only item.
impl<'g, 'w> LimitClock<'g, 'w> {
    pub(in crate::github) fn with_now(
        wait: &'g LimitWait<'w>,
        now: &'g (dyn Fn() -> Instant + Sync),
    ) -> Self {
        LimitClock { wait, now }
    }
}

// ---- The at-rest cache of final CI verdicts ---------------------------------------

// The time a seeded or pinned no-checks entry was first read.
const FIRST_READ_MS: u64 = 1_000_000_000_000;
const DAY_MS: u64 = 86_400_000;

// PR_110's entry as the cache file holds it.
fn no_checks_entry(first_read_ms: u64, confirmed: bool) -> Value {
    json!({
        "merged_at": "2026-08-17T10:30:00Z",
        "ci": { "kind": "nochecks", "first_read_ms": first_read_ms, "confirmed": confirmed }
    })
}

// The fixture's four merged closing pull requests as the cache file holds them once PR_110's
// no-checks read is confirmed: the merge time each was read for and its verdict, from the
// fixture's expected read, and nothing else.
fn fixture_ci_entries() -> Value {
    json!({
        "PR_73": {
            "merged_at": "2026-08-10T15:40:00Z",
            "ci": { "kind": "counted", "failed_heads": 1, "green": true }
        },
        "PR_81": {
            "merged_at": "2026-08-12T08:00:00Z",
            "ci": { "kind": "counted", "failed_heads": 1, "green": true }
        },
        "PR_82": {
            "merged_at": "2026-08-11T20:00:00Z",
            "ci": { "kind": "counted", "failed_heads": 0, "green": true }
        },
        "PR_110": no_checks_entry(FIRST_READ_MS, true)
    })
}

// The same entries after one read: PR_110's no-checks read is pending.
fn read_ci_entries() -> Value {
    with_entry(
        fixture_ci_entries(),
        "PR_110",
        no_checks_entry(FIRST_READ_MS, false),
    )
}

// The file, with a pending no-checks entry's first read time pinned, since a read stamps the
// clock.
fn read_saved(path: &Path) -> Value {
    let mut body = read_json(path);
    let ci = &mut body["entries"]["PR_110"]["ci"];
    if ci["kind"] == "nochecks" && ci["confirmed"] == false {
        ci["first_read_ms"] = json!(FIRST_READ_MS);
    }
    body
}

// The file after a day passed since PR_110's first read and a later read agreed.
fn confirm_no_checks(path: &Path) {
    let mut body = read_json(path);
    body["entries"]["PR_110"]["ci"]["confirmed"] = json!(true);
    write_json(path, &body);
}

// What one read settled under this login, with `actions_missing` withholding the Actions read.
fn settled(actions_missing: &[&str], verdicts: &[(&str, &str, CiEvidence)]) -> cache::CiCache {
    settled_at(FIRST_READ_MS, actions_missing, verdicts)
}

// The same, read at `read_ms`.
fn settled_at(
    read_ms: u64,
    actions_missing: &[&str],
    verdicts: &[(&str, &str, CiEvidence)],
) -> cache::CiCache {
    let permissions = CiPermissions::Read {
        checks_missing: vec![],
        actions_missing: actions_missing.iter().map(|a| a.to_string()).collect(),
        statuses_missing: vec![],
    };
    let mut settled = cache::CiCache::new(cache::ci_fingerprint(LOGIN, &permissions).unwrap());
    for (id, merged_at, evidence) in verdicts {
        settled.settle(id, merged_at, evidence, read_ms);
    }
    settled
}

fn pr73_verdict() -> (&'static str, &'static str, CiEvidence) {
    (
        "PR_73",
        "2026-08-10T15:40:00Z",
        CiEvidence::Counted {
            failed_heads: 1,
            green: true,
        },
    )
}

fn pr81_verdict() -> (&'static str, &'static str, CiEvidence) {
    (
        "PR_81",
        "2026-08-12T08:00:00Z",
        CiEvidence::Counted {
            failed_heads: 1,
            green: true,
        },
    )
}

// The answers a read needs when every verdict is saved: the GraphQL reads and the
// installations page, and no CI evidence read.
fn answers_without_ci(fixture: &Value) -> Vec<String> {
    project_answers(fixture, |_, _| {})[..=INSTALLATIONS_ANSWER].to_vec()
}

fn other_org_withholds_actions(key: &str, body: &mut Value) {
    if key == "installations" {
        *body = installations_body(&[
            ("flowgauge-labs", every_grant()),
            ("other-org", json!({ "checks": "read", "statuses": "read" })),
        ]);
    }
}

#[tokio::test]
async fn a_second_read_makes_no_rest_request_for_a_cached_pull_request() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-second-read");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let first = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&first.base, &state, Some(&path)).await;
    let detail = staged_ci_detail(&read);
    assert!(
        read.is_ok() && has_tokens(&detail, "ci_cached=0"),
        "{detail}"
    );
    assert_eq!(rest_ci_reads(&first), 13);
    confirm_no_checks(&path);

    let second = queued_http_server(answers_without_ci(&fixture));
    let (read, _) = fetch_project_with(&second.base, &state, Some(&path)).await;
    let detail = staged_ci_detail(&read);
    let read = read.expect("the second read loads");
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected_read(&fixture),
        "the saved verdicts are the ones the first read handed the page"
    );
    assert_eq!(
        second.raw_requests().len(),
        11,
        "the GraphQL reads and the installations page, and no CI evidence read"
    );
    assert_eq!(rest_ci_reads(&second), 0);
    assert_eq!(
        read.settled,
        ["PR_73", "PR_81", "PR_82", "PR_110"],
        "a saved verdict still settles in its own batch, in the read's order"
    );
    assert!(
        has_tokens(&detail, "ci_counted=3 ci_nochecks=1") && has_tokens(&detail, "ci_cached=4"),
        "and in the log line, by count: {detail}"
    );
}

#[tokio::test]
async fn the_cache_survives_a_new_session_under_the_same_login() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-new-session");
    let path = ci_cache_in(&tmp);
    let first = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&first.base, &connected_session(), Some(&path)).await;
    assert!(read.is_ok());
    confirm_no_checks(&path);

    // The next app run, signed in again as the same login.
    let second = queued_http_server(answers_without_ci(&fixture));
    let (read, _) = fetch_project_with(&second.base, &connected_session(), Some(&path)).await;
    assert_eq!(
        serde_json::to_value(read.expect("the read loads")).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(rest_ci_reads(&second), 0);
}

#[tokio::test]
async fn a_no_checks_read_is_read_again_until_a_read_a_day_later_agrees() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-no-checks-pending");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let first = queued_http_server(project_answers(&fixture, |_, _| {}));
    let before = u64::try_from(now_ms()).unwrap();
    let (read, _) = fetch_project_with(&first.base, &state, Some(&path)).await;
    let after = u64::try_from(now_ms()).unwrap();
    assert!(read.is_ok());
    let first_read = read_json(&path)["entries"]["PR_110"]["ci"]["first_read_ms"]
        .as_u64()
        .expect("a no-checks entry records when it was first read");
    assert!(
        (before..=after).contains(&first_read),
        "the first read's time {first_read} lies within {before}..={after}"
    );

    // PR_110 showed no checks, so one read is not final: the next load reads it again,
    // beside the three verdicts that are reused.
    let answers = project_answers(&fixture, |_, _| {});
    let reread_answers = || [&answers[..=INSTALLATIONS_ANSWER], &answers[PR110_ANSWER..]].concat();
    let second = queued_http_server(reread_answers());
    let (read, _) = fetch_project_with(&second.base, &state, Some(&path)).await;
    let detail = staged_ci_detail(&read);
    assert_eq!(
        rest_ci_reads(&second),
        3,
        "PR_110's runs, check runs and statuses are read again"
    );
    assert_eq!(read_count(&detail, "ci_cached"), 3, "{detail}");
    assert_eq!(
        serde_json::to_value(read.expect("the second read loads")).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(
        read_json(&path)["entries"]["PR_110"]["ci"],
        json!({ "kind": "nochecks", "first_read_ms": first_read, "confirmed": false }),
        "the second read, minutes later, keeps the first read's time and confirms nothing"
    );

    let now = u64::try_from(now_ms()).unwrap();
    let seed_first_read = |ago_ms: u64| {
        let mut body = read_json(&path);
        body["entries"]["PR_110"] = no_checks_entry(now - ago_ms, false);
        write_json(&path, &body);
        now - ago_ms
    };

    // A read 23 hours after the first one is not a day later: still read again, still pending.
    let seeded = seed_first_read(23 * 3_600_000);
    let third = queued_http_server(reread_answers());
    let (read, _) = fetch_project_with(&third.base, &state, Some(&path)).await;
    assert!(read.is_ok());
    assert_eq!(rest_ci_reads(&third), 3, "23 hours is not a day");
    assert_eq!(
        read_json(&path)["entries"]["PR_110"],
        no_checks_entry(seeded, false)
    );

    // A read 25 hours after it agrees: confirmed, keeping the first read's time.
    let seeded = seed_first_read(25 * 3_600_000);
    let fourth = queued_http_server(reread_answers());
    let (read, _) = fetch_project_with(&fourth.base, &state, Some(&path)).await;
    assert!(read.is_ok());
    assert_eq!(
        rest_ci_reads(&fourth),
        3,
        "the confirming read is itself a read"
    );
    assert_eq!(
        read_json(&path)["entries"]["PR_110"],
        no_checks_entry(seeded, true)
    );

    // Confirmed, the next load sends no request for it.
    let fifth = queued_http_server(answers_without_ci(&fixture));
    let (read, _) = fetch_project_with(&fifth.base, &state, Some(&path)).await;
    let detail = staged_ci_detail(&read);
    assert_eq!(rest_ci_reads(&fifth), 0);
    assert_eq!(read_count(&detail, "ci_cached"), 4, "{detail}");
    assert_eq!(
        serde_json::to_value(read.expect("the fifth read loads")).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(
        read_json(&path)["entries"]["PR_110"],
        no_checks_entry(seeded, true),
        "and saving the reused verdict keeps its first read time and its confirmation"
    );
}

// The no-checks entry's clock rule, through the file merge a read ends with.
#[test]
fn a_no_checks_entry_confirms_at_24_hours_and_restarts_on_a_moved_clock() {
    let tmp = TempDir::new("ci-cache-no-checks-clock");
    let path = ci_cache_in(&tmp);
    let state = GithubSession::default();
    let t = FIRST_READ_MS;
    let merged = "2026-08-17T10:30:00Z";
    let no_checks = |merged_at: &str, read_ms: u64| {
        settled_at(read_ms, &[], &[("PR_110", merged_at, CiEvidence::NoChecks)])
    };
    let save = |cache| store_ci_cache_if_current(&state, 0, 0, &path, cache).unwrap();
    let pr110 = || read_json(&path)["entries"]["PR_110"].clone();

    save(no_checks(merged, t));
    assert_eq!(
        pr110(),
        no_checks_entry(t, false),
        "the first read is pending"
    );
    save(no_checks(merged, t + DAY_MS - 1));
    assert_eq!(
        pr110(),
        no_checks_entry(t, false),
        "a millisecond short of a day agrees with nothing yet"
    );
    save(no_checks(merged, t + DAY_MS));
    assert_eq!(
        pr110(),
        no_checks_entry(t, true),
        "a day after the first read confirms it, keeping that time"
    );
    save(no_checks(merged, t + 5 * DAY_MS));
    assert_eq!(
        pr110(),
        no_checks_entry(t, true),
        "a confirmed entry stays confirmed"
    );

    // A clock that moved back restarts the day from the earlier time.
    std::fs::remove_file(&path).unwrap();
    save(no_checks(merged, t));
    save(no_checks(merged, t - 1));
    assert_eq!(
        pr110(),
        no_checks_entry(t - 1, false),
        "an earlier reading becomes the first read"
    );
    save(no_checks(merged, t - 1 + DAY_MS - 1));
    assert_eq!(pr110(), no_checks_entry(t - 1, false));
    save(no_checks(merged, t - 1 + DAY_MS));
    assert_eq!(pr110(), no_checks_entry(t - 1, true));

    // A changed merge time starts a new pending entry.
    let moved = "2026-08-18T10:30:00Z";
    save(no_checks(moved, t + 7 * DAY_MS));
    assert_eq!(
        pr110(),
        json!({
            "merged_at": moved,
            "ci": { "kind": "nochecks", "first_read_ms": t + 7 * DAY_MS, "confirmed": false }
        })
    );

    // A counted verdict replaces the entry.
    let counted = CiEvidence::Counted {
        failed_heads: 1,
        green: true,
    };
    save(settled(&[], &[("PR_110", moved, counted)]));
    assert_eq!(
        pr110(),
        json!({
            "merged_at": moved,
            "ci": { "kind": "counted", "failed_heads": 1, "green": true }
        })
    );

    // An unreadable read keeps nothing and leaves the entry as it was.
    let saved = std::fs::read(&path).unwrap();
    let mut unreadable = settled(&[], &[]);
    assert!(!unreadable.settle("PR_110", moved, &CiEvidence::Unreadable, t + 8 * DAY_MS));
    save(unreadable);
    assert_eq!(std::fs::read(&path).unwrap(), saved);
}

#[tokio::test]
async fn a_changed_login_or_permission_fingerprint_ignores_and_replaces_the_file() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-fingerprint");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let with_other = || with_entry(fixture_ci_entries(), "PR_other", other_entry());

    // Saved under another login: every verdict matches this read's, and none is reused.
    write_json(&path, &ci_cache_body("hubot", &[], with_other()));
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&server.base, &state, Some(&path)).await;
    assert_eq!(
        serde_json::to_value(read.expect("the read loads")).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(
        rest_ci_reads(&server),
        13,
        "another login's verdicts are read again"
    );
    assert_eq!(
        read_saved(&path),
        ci_cache_body(LOGIN, &[], read_ci_entries()),
        "and the file is replaced whole, the other Project's entry with it"
    );

    // The same login, but an account now withholds the Actions read.
    write_json(&path, &ci_cache_body(LOGIN, &[], with_other()));
    let server = queued_http_server(project_answers(&fixture, other_org_withholds_actions));
    let (read, _) = fetch_project_with(&server.base, &state, Some(&path)).await;
    assert!(read.is_ok());
    assert_eq!(
        rest_ci_reads(&server),
        13,
        "a changed permission list reads again"
    );
    assert_eq!(
        read_saved(&path),
        ci_cache_body(LOGIN, &["other-org"], read_ci_entries()),
        "and replaces the file whole"
    );
}

#[tokio::test]
async fn a_corrupt_or_oversized_cache_file_is_ignored_whole() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-corrupt");
    let path = ci_cache_in(&tmp);
    let valid = ci_cache_body(LOGIN, &[], fixture_ci_entries());
    let edited = |edit: &dyn Fn(&mut Value)| {
        let mut body = valid.clone();
        edit(&mut body);
        serde_json::to_vec(&body).unwrap()
    };
    let mut oversized = serde_json::to_vec(&valid).unwrap();
    oversized.resize(8 * 1024 * 1024 + 1, b' ');
    let long_id = "P".repeat(129);
    let hostile: Vec<(&str, Vec<u8>)> = vec![
        ("over 8 MB", oversized),
        ("unparsable", b"{\"version\":1,".to_vec()),
        (
            "wrong version: a version-1 file carrying this version's whole fingerprint",
            edited(&|b| b["version"] = json!(1)),
        ),
        (
            "a version-2 file: the version before a no-checks read was timed",
            edited(&|b| {
                b["version"] = json!(2);
                b["entries"]["PR_110"]["ci"] = json!({ "kind": "nochecks" });
            }),
        ),
        (
            "a version-3 file: saved before a re-run after the merge was judged by the attempt that stood at the merge",
            edited(&|b| b["version"] = json!(3)),
        ),
        (
            "a version-4 file: saved while a re-run after the merge was judged by its check runs started by the merge alone",
            edited(&|b| b["version"] = json!(4)),
        ),
        (
            "a no-checks entry in the version-2 shape under this version",
            edited(&|b| b["entries"]["PR_110"]["ci"] = json!({ "kind": "nochecks" })),
        ),
        (
            "a no-checks first read time that is a string",
            edited(&|b| b["entries"]["PR_110"]["ci"]["first_read_ms"] = json!("1000")),
        ),
        (
            "a negative no-checks first read time",
            edited(&|b| b["entries"]["PR_110"]["ci"]["first_read_ms"] = json!(-1)),
        ),
        (
            "a fractional no-checks first read time",
            edited(&|b| b["entries"]["PR_110"]["ci"]["first_read_ms"] = json!(1.5)),
        ),
        (
            "a no-checks confirmation that is not a boolean",
            edited(&|b| b["entries"]["PR_110"]["ci"]["confirmed"] = json!("true")),
        ),
        (
            "unknown field",
            edited(&|b| b["repository"] = json!("flowgauge-labs/flow-metrics-dashboard")),
        ),
        (
            "unknown fingerprint field",
            edited(&|b| b["fingerprint"]["token"] = json!(TOKEN)),
        ),
        (
            "unknown entry field",
            edited(&|b| b["entries"]["PR_73"]["title"] = json!("Ship the connector")),
        ),
        (
            "unknown counted field",
            edited(&|b| b["entries"]["PR_73"]["ci"]["sha"] = json!("73a0")),
        ),
        (
            "unknown nochecks field",
            edited(&|b| b["entries"]["PR_110"]["ci"]["reason"] = json!("none")),
        ),
        (
            "login outside GitHub's shape",
            edited(&|b| b["fingerprint"]["login"] = json!("octo cat")),
        ),
        (
            "withheld account outside GitHub's shape",
            edited(&|b| b["fingerprint"]["checks_missing"] = json!(["../other"])),
        ),
        (
            "account withholding Commit statuses outside GitHub's shape",
            edited(&|b| b["fingerprint"]["statuses_missing"] = json!(["../other"])),
        ),
        (
            "a version-1 file as that version wrote it, its fingerprint without the \
                 Commit statuses list",
            edited(&|b| {
                b["version"] = json!(1);
                b["fingerprint"]
                    .as_object_mut()
                    .unwrap()
                    .remove("statuses_missing");
                b["entries"] = json!({
                    "PR_110": {
                        "merged_at": "2026-08-17T10:30:00Z",
                        "ci": { "kind": "nochecks" }
                    }
                });
            }),
        ),
        (
            "pull request id with a slash",
            edited(&|b| b["entries"]["PR/1"] = other_entry()),
        ),
        (
            "empty pull request id",
            edited(&|b| b["entries"][""] = other_entry()),
        ),
        (
            "pull request id over 128 bytes",
            edited(&|b| b["entries"][long_id.as_str()] = other_entry()),
        ),
        (
            "merge time outside GitHub's shape",
            edited(&|b| b["entries"]["PR_73"]["merged_at"] = json!("2026-08-10 15:40:00")),
        ),
        (
            "failed heads over 10,000",
            edited(&|b| b["entries"]["PR_73"]["ci"]["failed_heads"] = json!(10_001)),
        ),
        (
            "counted with no failed head and no pass",
            edited(&|b| {
                b["entries"]["PR_73"]["ci"] =
                    json!({ "kind": "counted", "failed_heads": 0, "green": false })
            }),
        ),
        (
            "a kind never saved",
            edited(&|b| b["entries"]["PR_73"]["ci"] = json!({ "kind": "incomplete" })),
        ),
    ];
    for (label, bytes) in &hostile {
        std::fs::write(&path, bytes).unwrap();
        assert!(cache::load_ci_cache(&path).is_err(), "{label}");
    }

    // The file those are edited from loads, at the largest failed-head count kept.
    let at_limit = with_entry(
        fixture_ci_entries(),
        "PR_other",
        json!({
            "merged_at": "2026-07-01T09:00:00Z",
            "ci": { "kind": "counted", "failed_heads": 10_000, "green": true }
        }),
    );
    write_json(&path, &ci_cache_body(LOGIN, &[], at_limit));
    let Ok(Some(saved)) = cache::load_ci_cache(&path) else {
        panic!("a file in the shape this app writes loads");
    };
    let permissions = CiPermissions::Read {
        checks_missing: vec![],
        actions_missing: vec![],
        statuses_missing: vec![],
    };
    let fingerprint = cache::ci_fingerprint(LOGIN, &permissions).unwrap();
    let (id, merged_at, verdict) = pr73_verdict();
    assert!(cache::reusable_ci(&saved, &fingerprint, id, merged_at) == Some(verdict));

    // One hostile entry beside four that match this read: none of the four is reused.
    write_json(
        &path,
        &ci_cache_body(
            LOGIN,
            &[],
            with_entry(
                fixture_ci_entries(),
                "PR_other",
                json!({
                    "merged_at": "2026-07-01T09:00:00Z",
                    "ci": { "kind": "counted", "failed_heads": 10_001, "green": true }
                }),
            ),
        ),
    );
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&path)).await;
    let detail = staged_ci_detail(&read);
    assert_eq!(
        serde_json::to_value(read.expect("the read loads")).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(rest_ci_reads(&server), 13, "the file is ignored whole");
    assert!(
        has_tokens(&detail, "ci_cached=0 ci_cache=corrupt"),
        "and logged by its kind: {detail}"
    );
    assert_eq!(
        read_saved(&path),
        ci_cache_body(LOGIN, &[], read_ci_entries()),
        "and replaced at the end of the read"
    );
}

#[test]
fn an_unplaceable_incomplete_verdict_carries_its_reason_and_a_running_one_serializes_as_before() {
    assert_eq!(
        serde_json::to_value(CiEvidence::Incomplete { unplaceable: false }).unwrap(),
        json!({ "kind": "incomplete" })
    );
    assert_eq!(
        serde_json::to_value(CiEvidence::Incomplete { unplaceable: true }).unwrap(),
        json!({ "kind": "incomplete", "unplaceable": true })
    );
    assert_eq!(
        CiEvidence::from(ci::CiVerdict::Incomplete { unplaceable: true }),
        CiEvidence::Incomplete { unplaceable: true }
    );
}

#[test]
fn unfinal_evidence_is_never_cached() {
    let tmp = TempDir::new("ci-cache-unfinal");
    let path = ci_cache_in(&tmp);
    let at = "2026-08-10T15:40:00Z";
    let read = settled(
        &[],
        &[
            (
                "PR_counted",
                at,
                CiEvidence::Counted {
                    failed_heads: 2,
                    green: false,
                },
            ),
            ("PR_nochecks", at, CiEvidence::NoChecks),
            (
                "PR_incomplete",
                at,
                CiEvidence::Incomplete { unplaceable: false },
            ),
            ("PR_unreadable", at, CiEvidence::Unreadable),
            ("PR_capped", at, CiEvidence::Capped),
            ("PR_forcepushed", at, CiEvidence::ForcePushedNoActions),
            (
                "PR_forcepushedotherreporter",
                at,
                CiEvidence::ForcePushedOtherReporter,
            ),
            (
                "PR_budget",
                at,
                CiEvidence::BudgetExhausted {
                    reset: "2026-08-10T16:00:00Z".into(),
                },
            ),
        ],
    );
    store_ci_cache_if_current(&GithubSession::default(), 0, 0, &path, read).unwrap();
    assert_eq!(
        read_json(&path),
        ci_cache_body(
            LOGIN,
            &[],
            json!({
                "PR_counted": {
                    "merged_at": at,
                    "ci": { "kind": "counted", "failed_heads": 2, "green": false }
                },
                "PR_nochecks": {
                    "merged_at": at,
                    "ci": { "kind": "nochecks", "first_read_ms": FIRST_READ_MS, "confirmed": false }
                }
            })
        ),
        "only a counted or nochecks verdict is kept, the latter pending; every other kind is read again"
    );
}

// A verdict whose evidence has an unfinished reporter on any head is shown but not saved, on
// every route and whether or not that head is red, so a later load reads it again.
#[tokio::test]
async fn a_verdict_with_an_unfinished_head_is_shown_but_never_saved_on_any_route() {
    let fixture = project_fixture();
    let unfinished_run = |id, workflow, created| {
        with(
            with(
                with(
                    run(id, OID_110, "x", created),
                    "status",
                    json!("in_progress"),
                ),
                "conclusion",
                Value::Null,
            ),
            "workflow_id",
            json!(workflow),
        )
    };
    let unfinished_check = with(
        with(
            with(
                check_run(2, "circleci", 1, "x", Some("10:00")),
                "status",
                json!("in_progress"),
            ),
            "conclusion",
            Value::Null,
        ),
        "name",
        json!("lint"),
    );
    let cases: Vec<(&str, AnswerEdit, Vec<String>, Value, bool)> = vec![
        (
            "runs route: a red head with a second workflow still running",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(1, OID_110, "failure", "10:00"),
                    unfinished_run(2, 99, "10:05"),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, false),
            false,
        ),
        (
            "other reporter: a red head with a pending commit status",
            no_edit(),
            vec![
                ok(&runs(vec![run(1, OID_110, "failure", "10:00")])),
                no_check_runs(),
                ok(&statuses(vec![status(1, "pending", "10:00")])),
                ok(&commits(&[OID_110.to_string()])),
            ],
            counted(1, false),
            false,
        ),
        (
            "fallback: a red head with a check run still running",
            fallback_installations(json!({ "checks": "read", "statuses": "read" })),
            vec![
                ok(&commits(&[OID_110.to_string()])),
                ok(&check_runs(vec![
                    check_run(1, "circleci", 1, "failure", Some("09:40")),
                    unfinished_check,
                ])),
                no_statuses(),
            ],
            counted(1, false),
            false,
        ),
        (
            "later head: a green head, then a head after it still running",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(1, &head(1), "success", "10:00"),
                    unfinished_run(2, 7, "10:10"),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            false,
        ),
        (
            "other reporter: an earlier green head, the merged head never reached still running",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(1, &head(1), "success", "10:00"),
                    unfinished_run(2, 7, "10:10"),
                ])),
                no_check_runs(),
                ok(&statuses(vec![status(1, "pending", "10:10")])),
                ok(&commits(&[head(1), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            false,
        ),
        (
            "other reporter: an earlier green head, the merged head never reached unreadable",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(1, &head(1), "success", "10:00"),
                    unfinished_run(2, 7, "10:10"),
                ])),
                no_check_runs(),
                ok(&statuses(vec![
                    status(1, "pending", "10:10"),
                    status(1, "pending", "10:10"),
                ])),
                ok(&commits(&[head(1), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            false,
        ),
        (
            "control: a red head with nothing unfinished",
            no_edit(),
            vec![
                ok(&runs(vec![run(1, OID_110, "failure", "10:00")])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, false),
            true,
        ),
    ];
    for (what, edit, rest, shown, saved) in cases {
        let tmp = TempDir::new("ci-cache-unfinished-head");
        let path = ci_cache_in(&tmp);
        let mut answers = project_answers(&fixture, |k, b| edit(k, b));
        answers.truncate(PR110_ANSWER);
        answers.extend(rest);
        let queued = answers.len();
        let server = queued_http_server(answers);
        let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&path)).await;
        let read = read.unwrap_or_else(|e| panic!("{what}: the Project loads, not {e}"));
        assert_eq!(
            server.raw_requests().len(),
            queued,
            "{what}: every queued answer was asked for once"
        );
        assert_eq!(ci_of(&read, "PR_110"), shown, "{what}: the verdict shown");
        let entries = read_json(&path)["entries"].clone();
        assert_eq!(
            entries.get("PR_110").is_some(),
            saved,
            "{what}: PR_110 saved in the file"
        );
        assert!(
            entries.get("PR_73").is_some(),
            "{what}: a finished verdict is still saved"
        );
    }
}

// The stop lands after PR_73's verdict was read and before PR_81's first request. PR_73's
// verdict stays saved; nothing after the stop writes; the next load reads what is left.
#[tokio::test]
async fn a_read_stopped_partway_keeps_what_it_saved_and_writes_nothing_after() {
    let fixture = project_fixture();
    type Stop = fn(&GithubSession, &Path);
    let stops: [(&str, Stop); 3] = [
        ("cancelled", |state, _| cancel_project_pull(state)),
        ("superseded", |state, _| {
            start_project_pull(state);
        }),
        ("disconnected", |state, path| {
            disconnect_impl(state, path.parent());
        }),
    ];
    for (kind, stop) in stops {
        let tmp = TempDir::new("ci-cache-stopped-read");
        let path = ci_cache_in(&tmp);
        let state = connected_session();
        let server = queued_http_server(project_answers(&fixture, |_, _| {}));
        project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {})
            .await
            .expect("the core answers");
        project_merged_fetch_impl(&client(), &server.base, &state)
            .await
            .expect("the merged stage answers");
        // The first batch is PR_73's verdict, settled and saved.
        let read = project_ci_fetch_impl(&client(), &server.base, &state, Some(&path), &|_| {
            stop(&state, &path);
        })
        .await;
        assert!(
            read.is_err(),
            "{kind}: a stopped load hands the page nothing"
        );
        if kind == "disconnected" {
            assert!(
                !path.exists(),
                "{kind}: Disconnect deleted the file and nothing wrote it again"
            );
            continue;
        }
        assert!(
            path.exists(),
            "{kind}: PR_73's verdict was saved before the stop"
        );
        assert_eq!(
            read_json(&path),
            ci_cache_body(
                LOGIN,
                &[],
                json!({ "PR_73": fixture_ci_entries()["PR_73"].clone() })
            ),
            "{kind}: the file holds what was read before the stop and nothing after it"
        );
        if kind != "cancelled" {
            continue;
        }

        // The next load continues from there: PR_73 is reused and the rest is read.
        let answers = project_answers(&fixture, |_, _| {});
        let next = queued_http_server(
            [&answers[..=INSTALLATIONS_ANSWER], &answers[PR81_ANSWER..]].concat(),
        );
        let (read, _) = fetch_project_with(&next.base, &connected_session(), Some(&path)).await;
        let detail = staged_ci_detail(&read);
        assert_eq!(rest_ci_reads(&next), 10, "PR_81, PR_82 and PR_110 are read");
        assert_eq!(read_count(&detail, "ci_cached"), 1, "{detail}");
        assert_eq!(
            serde_json::to_value(read.expect("the next load loads")).unwrap(),
            expected_read(&fixture)
        );
    }
}

#[tokio::test]
async fn disconnect_removes_the_cache_file() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-disconnect");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&server.base, &state, Some(&path)).await;
    assert!(read.is_ok() && path.exists());
    let temp = tmp.0.join(format!("{}.tmp", cache::CI_CACHE_FILE));
    std::fs::write(&temp, b"left by a write that stopped").unwrap();
    assert_eq!(
        serde_json::to_value(disconnect_impl(&state, Some(&tmp.0))).unwrap(),
        json!([])
    );
    assert!(!path.exists(), "Disconnect deletes the saved verdicts");
    assert!(!temp.exists(), "and the temp file a write left");

    // A file that cannot be removed is named in the answer, and the temp file is still removed.
    std::fs::create_dir(&path).unwrap();
    std::fs::write(&temp, b"left by a write that stopped").unwrap();
    assert_eq!(
        serde_json::to_value(disconnect_impl(&state, Some(&tmp.0))).unwrap(),
        json!(["ci_cache"])
    );
    assert!(
        !temp.exists(),
        "the temp file is attempted when the file is not"
    );
}

#[test]
fn a_disconnect_between_read_end_and_write_leaves_no_file() {
    let tmp = TempDir::new("ci-cache-disconnect-race");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let generation = start_project_pull(&state);
    let epoch = lock_field(&state.cell).epoch;
    write_json(&path, &ci_cache_body(LOGIN, &[], fixture_ci_entries()));
    disconnect_impl(&state, Some(&tmp.0));
    assert!(!path.exists(), "Disconnect deletes the saved verdicts");
    store_ci_cache_if_current(
        &state,
        epoch,
        generation,
        &path,
        settled(&[], &[pr73_verdict()]),
    )
    .unwrap();
    assert!(
        !path.exists(),
        "and a read that finished before it saves none of its own"
    );
}

#[test]
fn a_superseded_or_cancelled_read_writes_nothing() {
    let tmp = TempDir::new("ci-cache-fence");
    let path = ci_cache_in(&tmp);
    let stamps = |state: &GithubSession| {
        let generation = start_project_pull(state);
        (lock_field(&state.cell).epoch, generation)
    };
    let store = |state: &GithubSession, (epoch, generation): (u64, u64)| {
        store_ci_cache_if_current(
            state,
            epoch,
            generation,
            &path,
            settled(&[], &[pr73_verdict()]),
        )
        .unwrap();
    };

    let state = connected_session();
    let read = stamps(&state);
    start_project_pull(&state);
    store(&state, read);
    assert!(!path.exists(), "a newer pull superseded the read");

    let state = connected_session();
    let read = stamps(&state);
    state.pull_cancel.store(true, Ordering::SeqCst);
    store(&state, read);
    assert!(!path.exists(), "the read was cancelled");

    let state = connected_session();
    let read = stamps(&state);
    drop_current(&mut lock_field(&state.cell));
    store(&state, read);
    assert!(!path.exists(), "the credential it read under is gone");

    let state = connected_session();
    let read = stamps(&state);
    store(&state, read);
    assert_eq!(
        read_json(&path),
        ci_cache_body(
            LOGIN,
            &[],
            json!({ "PR_73": fixture_ci_entries()["PR_73"].clone() })
        ),
        "the same read, still current, writes"
    );
}

#[tokio::test]
async fn a_ci_send_waits_while_a_limit_wait_holds_the_gate() {
    let server = queued_http_server(vec![pr502_runs_answer()]);
    let state = connected_session();
    let client = client();
    let ctx = begin_pull(&client, &server.base, &state, &|_| {})
        .await
        .unwrap();
    let gate = tokio::sync::RwLock::new(());
    let exhausted = Mutex::new(None);
    let mut reader = CiReader {
        ctx: &ctx,
        exhausted: &exhausted,
        repository_stopped: false,
        network_failed: false,
        on_limit: OnRateLimit::WaitOut {
            clock: LimitClock::real(&no_limit_wait),
            gate: &gate,
            lanes: 2,
        },
    };
    let path = RepoPath::new("octo-team/flow")
        .unwrap()
        .runs("fix/empty-board", None, 1);
    let held = gate.write().await;
    let mut get = std::pin::pin!(reader.get(&path));
    // One poll is enough: nothing is awaited before the send takes the gate, and a send counts
    // itself before its first await.
    tokio::select! {
        biased;
        _ = &mut get => panic!("sent while the gate was held"),
        () = std::future::ready(()) => {}
    }
    assert_eq!(ctx.requests.load(Ordering::SeqCst), 0);
    assert!(server.raw_requests().is_empty());
    drop(held);
    let got = tokio::time::timeout(std::time::Duration::from_secs(10), get)
        .await
        .expect("the send never resumed");
    assert!(got.is_ok());
    assert_eq!(ctx.requests.load(Ordering::SeqCst), 1);
    assert_eq!(
        request_lines(&server),
        ["GET /repos/octo-team/flow/actions/runs?branch=fix%2Fempty-board&per_page=100&page=1 HTTP/1.1"]
    );
}

#[tokio::test]
async fn a_newer_load_ends_a_limit_wait_at_once() {
    let limit = json_response_with_header(
        429,
        "retry-after: 7",
        &json!({ "message": "Too many requests" }),
    );
    let server = queued_http_server(vec![limit]);
    let state = connected_session();
    let client = client();
    let ctx = begin_pull(&client, &server.base, &state, &|_| {})
        .await
        .unwrap();
    let gate = tokio::sync::RwLock::new(());
    let exhausted = Mutex::new(None);
    let requested = tokio::sync::Notify::new();
    // An endless wait that watches nothing, so only the read itself can end it.
    let endless: &LimitWait<'_> = &|_| {
        requested.notify_one();
        Box::pin(std::future::pending())
    };
    let mut reader = CiReader {
        ctx: &ctx,
        exhausted: &exhausted,
        repository_stopped: false,
        network_failed: false,
        on_limit: OnRateLimit::WaitOut {
            clock: LimitClock::real(endless),
            gate: &gate,
            lanes: 2,
        },
    };
    let path = RepoPath::new("octo-team/flow")
        .unwrap()
        .runs("fix/empty-board", None, 1);
    let newer_load = async {
        requested.notified().await;
        start_project_pull(&state);
    };
    let (got, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(reader.get(&path), newer_load)
    })
    .await
    .expect("the limit wait did not end when a newer load superseded the read");
    assert!(
        matches!(got, Err(CiStop::Load(GithubFailure::Superseded))),
        "the superseded read ends as Superseded"
    );
}

#[tokio::test]
async fn a_stop_ends_a_limit_wait_at_once() {
    let limit = json_response_with_header(
        429,
        "retry-after: 7",
        &json!({ "message": "Too many requests" }),
    );
    let server = queued_http_server(vec![limit]);
    let state = connected_session();
    let client = client();
    let ctx = begin_pull(&client, &server.base, &state, &|_| {})
        .await
        .unwrap();
    let gate = tokio::sync::RwLock::new(());
    let exhausted = Mutex::new(None);
    let requested = tokio::sync::Notify::new();
    // An endless wait that watches nothing, so only the read itself can end it.
    let endless: &LimitWait<'_> = &|_| {
        requested.notify_one();
        Box::pin(std::future::pending())
    };
    let mut reader = CiReader {
        ctx: &ctx,
        exhausted: &exhausted,
        repository_stopped: false,
        network_failed: false,
        on_limit: OnRateLimit::WaitOut {
            clock: LimitClock::real(endless),
            gate: &gate,
            lanes: 2,
        },
    };
    let path = RepoPath::new("octo-team/flow")
        .unwrap()
        .runs("fix/empty-board", None, 1);
    let stop = async {
        requested.notified().await;
        state.pull_cancel.store(true, Ordering::SeqCst);
    };
    let (got, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(reader.get(&path), stop)
    })
    .await
    .expect("the limit wait did not end when the load was stopped");
    assert!(
        matches!(got, Err(CiStop::Load(GithubFailure::Cancelled))),
        "the stopped read ends as Cancelled"
    );
}

#[tokio::test]
async fn a_missing_data_folder_is_created_and_an_unwritable_one_is_logged() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-folder");
    let nested = tmp
        .0
        .join("app-data")
        .join("flowgauge")
        .join(cache::CI_CACHE_FILE);
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&nested)).await;
    assert!(read.is_ok() && !staged_ci_detail(&read).contains("ci_cache=unwritable"));
    assert_eq!(
        read_saved(&nested),
        ci_cache_body(LOGIN, &[], read_ci_entries()),
        "the data folder is created"
    );

    // A data folder that is a file cannot hold the cache.
    let blocker = tmp.0.join("blocker");
    std::fs::write(&blocker, b"").unwrap();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(
        &server.base,
        &connected_session(),
        Some(&blocker.join(cache::CI_CACHE_FILE)),
    )
    .await;
    let detail = staged_ci_detail(&read);
    assert_eq!(
        serde_json::to_value(read.expect("the read loads")).unwrap(),
        expected_read(&fixture),
        "an unsaved verdict leaves the read as it was"
    );
    assert!(detail.contains("ci_cache=unwritable"), "{detail}");

    // No data folder at all is unwritable too.
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    assert!(read.is_ok() && staged_ci_detail(&read).contains("ci_cache=unwritable"));
}

#[cfg(unix)]
#[test]
fn an_unreadable_file_is_kept_and_the_write_fails() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = TempDir::new("ci-cache-unreadable");
    let path = ci_cache_in(&tmp);
    let saved = serde_json::to_vec(&ci_cache_body(LOGIN, &[], fixture_ci_entries())).unwrap();
    std::fs::write(&path, &saved).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let written = cache::write_ci_cache(&path, settled(&[], &[pr73_verdict()]));
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(
        written.is_err(),
        "a file that cannot be read is not replaced"
    );
    assert_eq!(std::fs::read(&path).unwrap(), saved, "and keeps its bytes");
}

#[cfg(unix)]
#[test]
fn a_stale_temp_file_never_weakens_the_mode() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = TempDir::new("ci-cache-mode");
    let path = ci_cache_in(&tmp);
    let temp = tmp.0.join(format!("{}.tmp", cache::CI_CACHE_FILE));
    let world_readable = || std::fs::Permissions::from_mode(0o644);
    std::fs::write(&temp, b"left by a write that never finished").unwrap();
    std::fs::set_permissions(&temp, world_readable()).unwrap();
    write_json(&path, &ci_cache_body(LOGIN, &[], json!({})));
    std::fs::set_permissions(&path, world_readable()).unwrap();

    store_ci_cache_if_current(
        &GithubSession::default(),
        0,
        0,
        &path,
        settled(&[], &[pr73_verdict()]),
    )
    .unwrap();
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "owner-only, whatever the stale files said");
    assert!(!temp.exists());
    assert_eq!(
        read_json(&path),
        ci_cache_body(
            LOGIN,
            &[],
            json!({ "PR_73": fixture_ci_entries()["PR_73"].clone() })
        )
    );
}

#[tokio::test]
async fn another_projects_entries_survive_a_read() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-other-project");
    let path = ci_cache_in(&tmp);
    write_json(
        &path,
        &ci_cache_body(LOGIN, &[], json!({ "PR_other": other_entry() })),
    );
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&path)).await;
    assert!(read.is_ok());
    assert_eq!(
        read_saved(&path),
        ci_cache_body(
            LOGIN,
            &[],
            with_entry(read_ci_entries(), "PR_other", other_entry())
        ),
        "a read adds its own verdicts and removes none it did not settle"
    );
}

#[test]
fn a_stale_read_finishing_late_cannot_shrink_the_file() {
    let tmp = TempDir::new("ci-cache-stale");
    let path = ci_cache_in(&tmp);
    let state = connected_session();
    let stale = start_project_pull(&state);
    let epoch = lock_field(&state.cell).epoch;
    let current = start_project_pull(&state);
    // The newer read saved its verdicts under the permission list it read.
    store_ci_cache_if_current(
        &state,
        epoch,
        current,
        &path,
        settled(&["other-org"], &[pr73_verdict()]),
    )
    .unwrap();
    let newer = std::fs::read(&path).expect("the newer read saved its verdicts");

    // The older read, under the list it read before, would replace the file whole.
    store_ci_cache_if_current(&state, epoch, stale, &path, settled(&[], &[pr81_verdict()]))
        .unwrap();
    assert_eq!(
        std::fs::read(&path).unwrap(),
        newer,
        "the stale read writes nothing"
    );

    store_ci_cache_if_current(
        &state,
        epoch,
        current,
        &path,
        settled(&["other-org"], &[pr81_verdict()]),
    )
    .unwrap();
    let entries = fixture_ci_entries();
    assert_eq!(
        read_json(&path),
        ci_cache_body(
            LOGIN,
            &["other-org"],
            json!({ "PR_73": entries["PR_73"].clone(), "PR_81": entries["PR_81"].clone() })
        ),
        "while a current one adds to it"
    );
}

#[tokio::test]
async fn a_write_merges_what_another_read_stored_meanwhile() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-meanwhile");
    let path = ci_cache_in(&tmp);
    write_json(
        &path,
        &ci_cache_body(LOGIN, &[], json!({ "PR_saved": other_entry() })),
    );
    // Held at PR_73's runs read, after the file was loaded and before any verdict is saved.
    let server = serve_in_order(
        project_answers(&fixture, |_, _| {}),
        Some(INSTALLATIONS_ANSWER + 1),
    );
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let (base, cache_path) = (server.base.clone(), path.clone());
    let pull = tokio::spawn(async move {
        fetch_project_with(&base, &pulling, Some(&cache_path))
            .await
            .0
    });
    server.wait_received().await;
    write_json(
        &path,
        &ci_cache_body(
            LOGIN,
            &[],
            json!({ "PR_saved": other_entry(), "PR_meanwhile": other_entry() }),
        ),
    );
    server.release();
    assert!(pull.await.unwrap().is_ok());
    let entries = with_entry(read_ci_entries(), "PR_saved", other_entry());
    assert_eq!(
        read_saved(&path),
        ci_cache_body(
            LOGIN,
            &[],
            with_entry(entries, "PR_meanwhile", other_entry())
        ),
        "the write merges into the file as it is when written, not as it was loaded"
    );
}

#[tokio::test]
async fn a_changed_merge_time_is_read_again_not_reused() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-merge-time");
    let path = ci_cache_in(&tmp);
    let saved = with_entry(
        fixture_ci_entries(),
        "PR_73",
        json!({
            "merged_at": "2026-08-09T15:40:00Z",
            "ci": { "kind": "counted", "failed_heads": 7, "green": false }
        }),
    );
    write_json(&path, &ci_cache_body(LOGIN, &[], saved));
    // The GraphQL reads, the installations page and PR_73's runs, merged-head check runs and
    // statuses: nothing else.
    let answers = project_answers(&fixture, |_, _| {})[..=INSTALLATIONS_ANSWER + 3].to_vec();
    let server = queued_http_server(answers);
    let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&path)).await;
    let detail = staged_ci_detail(&read);
    assert_eq!(
        serde_json::to_value(read.expect("the read loads")).unwrap(),
        expected_read(&fixture),
        "PR_73 carries the verdict read now, not the one saved for another merge time"
    );
    assert_eq!(rest_ci_reads(&server), 3);
    assert!(has_tokens(&detail, "ci_cached=3"), "{detail}");
    assert_eq!(
        read_json(&path),
        ci_cache_body(LOGIN, &[], fixture_ci_entries())
    );
}

#[tokio::test]
async fn the_cache_file_holds_only_ids_merge_times_verdicts_and_the_fingerprint() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-content");
    let path = ci_cache_in(&tmp);
    let server = queued_http_server(project_answers(&fixture, |key, body| {
        if key == "installations" {
            *body = installations_body(&[
                ("flowgauge-labs", every_grant()),
                ("other-org", json!({ "checks": "read" })),
            ]);
        }
    }));
    let (read, _) = fetch_project_with(&server.base, &connected_session(), Some(&path)).await;
    assert!(read.is_ok());
    let mut expected = ci_cache_body(LOGIN, &["other-org"], read_ci_entries());
    expected["fingerprint"]["statuses_missing"] = json!(["other-org"]);
    assert_eq!(
        read_saved(&path),
        expected,
        "the fingerprint names the accounts withholding each read, Commit statuses included"
    );
    let bytes = String::from_utf8(std::fs::read(&path).unwrap()).unwrap();
    for never in [
        "flowgauge-labs",
        "flow-metrics-dashboard",
        "number",
        "title",
        "Ship the connector",
        "job/",
        "job%2F",
        "a0000000",
        "branch",
        "sha",
        "9731",
        "9811",
        "SENTINEL",
        "sentinel-",
        TOKEN,
    ] {
        assert!(
            !bytes.contains(never),
            "the cache file carries {never}: {bytes}"
        );
    }
}

// ---- T14: CI evidence per merged closing pull request -----------------------------
//
// PR_110 is the fixture's last merged closing pull request: opened 2026-08-17 09:00, merged
// 10:30 at head OID_110 from branch feature/rename-column, with no draft events (ready
// throughout). Its REST answers come last, so a case replaces them alone.

// An earlier head of PR_110's branch: forty digits, a commit id GitHub could have issued.
fn head(n: u32) -> String {
    format!("{n:040}")
}

fn at(time: &str) -> String {
    format!("2026-08-17T{time}:00Z")
}

// One workflow run of PR_110's branch in its own repository, in the runs list's shape; a case
// changes what it is about.
fn run(id: u64, sha: &str, conclusion: &str, created: &str) -> Value {
    json!({
        "id": id,
        "name": "CI",
        "workflow_id": 7,
        "event": "pull_request",
        "run_attempt": 1,
        "head_sha": sha,
        "head_branch": "feature/rename-column",
        "status": "completed",
        "conclusion": conclusion,
        "created_at": at(created),
        "run_started_at": at(created),
        "check_suite_id": id + 1000,
        "head_repository": { "full_name": "flowgauge-labs/flow-metrics-dashboard" }
    })
}

fn with(mut value: Value, key: &str, field: Value) -> Value {
    value[key] = field;
    value
}

fn check_run(id: u64, app: &str, suite: u64, conclusion: &str, started: Option<&str>) -> Value {
    json!({
        "id": id,
        "name": "test",
        "app": { "slug": app },
        "check_suite": { "id": suite },
        "status": "completed",
        "conclusion": conclusion,
        "started_at": started.map(at)
    })
}

fn commits_line(repo: &str, page: u32) -> String {
    format!("GET {repo}/pulls/110/commits?per_page=100&page={page} HTTP/1.1")
}

// One commit status in the statuses list's shape.
fn status(id: u64, state: &str, created: &str) -> Value {
    json!({
        "id": id,
        "state": state,
        "context": "ci/jenkins",
        "created_at": at(created)
    })
}

fn no_edit() -> AnswerEdit {
    Box::new(|_, _| {})
}

type CiCase = (&'static str, AnswerEdit, Vec<String>, Value, Vec<String>);

async fn assert_pr110_cases(cases: Vec<CiCase>) {
    for (what, edit, rest, ci, expected_requests) in cases {
        let (read, requests) = read_pr110(&edit, rest).await;
        let read = read.unwrap_or_else(|e| panic!("{what}: the Project loads, not {e}"));
        assert_eq!(ci_of(&read, "PR_110"), ci, "{what}");
        assert_eq!(requests, expected_requests, "{what}: the requests");
        assert_eq!(
            ci_of(&read, "PR_73"),
            counted(1, true),
            "{what}: the earlier pull requests keep their evidence"
        );
    }
}

#[tokio::test]
async fn the_actions_route_counts_failed_heads_from_the_runs_it_keeps() {
    let (h1, h9) = (head(1), head(9));
    let push = |run: Value| with(run, "event", json!("push"));
    let early_push_and_merged_pass = || {
        ok(&runs(vec![
            run(2, OID_110, "success", "10:00"),
            push(run(1, &h9, "failure", "08:50")),
        ]))
    };
    let hundred = |from: u32| commits(&(from..from + 100).map(head).collect::<Vec<_>>());
    let cases: Vec<CiCase> = vec![
        (
            "D: a cancelled run hides a failed check run, which the head's check runs show",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "cancelled", "09:10"),
                ])),
                no_check_runs(),
                no_statuses(),
                ok(&check_runs(vec![check_run(
                    11,
                    "github-actions",
                    1001,
                    "failure",
                    Some("09:11"),
                )])),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                check_runs_line(REPO, &h1, 1),
            ],
        ),
        (
            "G: a re-run passed, and its head's check runs keep the failed first attempt",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    with(run(1, &h1, "success", "09:10"), "run_attempt", json!(2)),
                ])),
                no_check_runs(),
                no_statuses(),
                ok(&check_runs(vec![
                    check_run(12, "github-actions", 1001, "success", Some("09:12")),
                    check_run(11, "github-actions", 1001, "failure", Some("09:05")),
                ])),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                check_runs_line(REPO, &h1, 1),
            ],
        ),
        (
            "M2: the walk stops at the first witnessed green head, so a later cancelled run \
                 costs no hidden-attempt check-runs read beyond the discovery read of the merged \
                 head",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(3, OID_110, "success", "10:05"),
                    run(2, OID_110, "cancelled", "10:00"),
                    run(1, &h1, "success", "09:10"),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "L: a fork's run and another branch's run are dropped",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(3, OID_110, "success", "10:00"),
                    with(
                        run(2, &h1, "failure", "09:20"),
                        "head_repository",
                        json!({ "full_name": "fork-owner/flow-metrics-dashboard" }),
                    ),
                    with(
                        run(1, &h1, "failure", "09:10"),
                        "head_branch",
                        json!("main"),
                    ),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "N: an early push run on a commit in the pull request's commit list is kept",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    push(run(1, &h1, "failure", "08:50")),
                ])),
                ok(&commits(&[h1.clone(), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                commits_line(REPO, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "N3: an early run on a head with a later run needs no commit list",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    push(run(1, OID_110, "failure", "08:50")),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, false),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "O: an early run on a commit in neither set is dropped",
            no_edit(),
            vec![
                early_push_and_merged_pass(),
                ok(&commits(&[h1.clone(), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                commits_line(REPO, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "P: no early run, no commit list",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "failure", "09:10"),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "a run re-run before the merge and red from its conclusion costs no check-runs \
                 read",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    with(
                        with(run(1, &h1, "failure", "09:10"), "run_attempt", json!(2)),
                        "run_started_at",
                        json!(at("09:40")),
                    ),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "Q: a commit list of 250, GitHub's most, may be cut short",
            no_edit(),
            vec![
                early_push_and_merged_pass(),
                more(&hundred(100)),
                more(&hundred(200)),
                ok(&commits(&(300..350).map(head).collect::<Vec<_>>())),
            ],
            ci_kind("capped"),
            vec![
                runs_line(true, 1),
                commits_line(REPO, 1),
                commits_line(REPO, 2),
                commits_line(REPO, 3),
            ],
        ),
        (
            "Q: 249 commits are the whole list",
            no_edit(),
            vec![
                early_push_and_merged_pass(),
                more(&hundred(100)),
                more(&hundred(200)),
                ok(&commits(&(300..349).map(head).collect::<Vec<_>>())),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                commits_line(REPO, 1),
                commits_line(REPO, 2),
                commits_line(REPO, 3),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "R: five pages of runs and GitHub has more",
            no_edit(),
            (1..=6)
                .map(|id| more(&runs(vec![run(id, OID_110, "success", "10:00")])))
                .collect(),
            ci_kind("capped"),
            (1..=5).map(|page| runs_line(true, page)).collect(),
        ),
        (
            "S: more draft events than the batch reads",
            on_pr110(|pr| pr["draftEvents"]["pageInfo"]["hasNextPage"] = json!(true)),
            vec![],
            ci_kind("capped"),
            vec![],
        ),
        (
            "a force-pushed pull request whose branch's runs all came from another repository",
            on_pr110(|pr| pr["forcePushes"]["totalCount"] = json!(1)),
            vec![ok(&runs(vec![with(
                run(1, OID_110, "success", "10:00"),
                "head_repository",
                json!({ "full_name": "someone-else/flow-metrics-dashboard" }),
            )]))],
            ci_kind("forcepushednoactions"),
            vec![runs_line(true, 1)],
        ),
        (
            "a force-pushed pull request with no run from elsewhere is cross-checked as usual",
            on_pr110(|pr| pr["forcePushes"]["totalCount"] = json!(1)),
            vec![ok(&runs(vec![])), no_check_runs(), no_statuses()],
            ci_kind("nochecks"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "the merged head's run re-run after the merge to a failure is judged by the \
                 attempt that passed at the merge, from the check runs already read",
            no_edit(),
            vec![
                ok(&runs(vec![with(
                    with(run(1, OID_110, "failure", "10:00"), "run_attempt", json!(2)),
                    "run_started_at",
                    json!(at("10:40")),
                )])),
                ok(&check_runs(vec![
                    check_run(11, "github-actions", 1001, "success", Some("10:01")),
                    check_run(12, "github-actions", 1001, "failure", Some("10:41")),
                ])),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
    ];
    assert_pr110_cases(cases).await;
}

#[tokio::test]
async fn a_runs_list_without_the_merged_head_is_cross_checked_before_it_is_trusted() {
    let h1 = head(1);
    let evidence = |started: Option<&str>| {
        ok(&check_runs(vec![check_run(
            21,
            "github-actions",
            1,
            "success",
            started,
        )]))
    };
    let first_reads = vec![runs_line(true, 1), check_runs_line(REPO, OID_110, 1)];
    let with_reread = || {
        let mut lines = first_reads.clone();
        lines.push(runs_line(false, 1));
        lines
    };
    // A list that stands is followed by the merged head's statuses.
    let then_statuses = |mut lines: Vec<String>| {
        lines.push(statuses_line(REPO, OID_110, 1));
        lines
    };
    let cases: Vec<CiCase> = vec![
        (
            "V1: an empty list, a queued Actions run on the merged head, and a re-read that is \
                 still empty",
            no_edit(),
            vec![ok(&runs(vec![])), evidence(None), ok(&runs(vec![]))],
            ci_kind("unreadable"),
            with_reread(),
        ),
        (
            "V2: an empty list and no check run on the merged head",
            no_edit(),
            vec![ok(&runs(vec![])), no_check_runs(), no_statuses()],
            ci_kind("nochecks"),
            then_statuses(first_reads.clone()),
        ),
        (
            "V4: runs, none on the merged head, an Actions run there started before the \
                 merge, and a re-read that still lacks it",
            no_edit(),
            vec![
                ok(&runs(vec![run(1, &h1, "failure", "09:10")])),
                evidence(Some("10:00")),
                ok(&runs(vec![run(1, &h1, "failure", "09:10")])),
            ],
            ci_kind("unreadable"),
            with_reread(),
        ),
        (
            "V5: only Actions runs started after the merge",
            no_edit(),
            vec![ok(&runs(vec![])), evidence(Some("10:31")), no_statuses()],
            ci_kind("nochecks"),
            then_statuses(first_reads.clone()),
        ),
        (
            "V6: only another app's check runs, whose failure on the merged head counts",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                ok(&check_runs(vec![check_run(
                    21,
                    "circleci",
                    1,
                    "failure",
                    Some("09:30"),
                )])),
                no_statuses(),
                ok(&commits(&[OID_110.to_string()])),
            ],
            counted(1, false),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
            ],
        ),
        (
            "V7: three pages without evidence and GitHub has more",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                more(&check_runs(vec![])),
                more(&check_runs(vec![])),
                more(&check_runs(vec![])),
            ],
            ci_kind("capped"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                check_runs_line(REPO, OID_110, 2),
                check_runs_line(REPO, OID_110, 3),
            ],
        ),
        (
            "V8: the branch-only re-read carries the merged head, and its run after the merge \
                 is dropped",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                evidence(Some("10:00")),
                ok(&runs(vec![
                    run(3, OID_110, "failure", "10:45"),
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "failure", "09:10"),
                ])),
                no_statuses(),
            ],
            counted(1, true),
            then_statuses(with_reread()),
        ),
        (
            "V9: the re-read has runs but still not the merged head",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                evidence(Some("10:30")),
                ok(&runs(vec![run(1, &h1, "failure", "09:10")])),
            ],
            ci_kind("unreadable"),
            with_reread(),
        ),
        (
            "a clean cross-check keeps the earlier heads the list carried",
            no_edit(),
            vec![
                ok(&runs(vec![run(1, &h1, "failure", "09:10")])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(1, false),
            then_statuses(first_reads.clone()),
        ),
    ];
    assert_pr110_cases(cases).await;
}

// Every pull request's merged head is read for another reporter: its check runs from every
// app and its commit statuses. One seen there (or among a hidden-attempt head's check runs)
// walks every head in commit order, each read for its check runs and statuses, to the first
// witnessed green head.
#[tokio::test]
async fn another_reporter_on_the_merged_head_judges_every_head_on_every_reporter() {
    let (h1, h2, h3) = (head(1), head(2), head(3));
    let force_pushed = || on_pr110(|pr| pr["forcePushes"]["totalCount"] = json!(1));
    let circleci =
        |id, conclusion, started| check_run(id, "circleci", 9, conclusion, Some(started));
    let actions_pass = || check_run(40, "github-actions", 1004, "success", Some("10:00"));
    let merged_pass = || ok(&runs(vec![run(4, OID_110, "success", "10:00")]));
    let cases: Vec<CiCase> = vec![
        (
            "F6: a red from Actions alone, one from another app alone while Actions passed, \
                 and one from both count a head each, before the green merged head",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(4, OID_110, "success", "10:00"),
                    run(3, &h3, "failure", "09:30"),
                    run(2, &h2, "success", "09:20"),
                    run(1, &h1, "failure", "09:10"),
                ])),
                ok(&check_runs(vec![circleci(34, "success", "10:01")])),
                no_statuses(),
                ok(&commits(&[
                    h1.clone(),
                    h2.clone(),
                    h3.clone(),
                    OID_110.to_string(),
                ])),
                no_check_runs(),
                no_statuses(),
                ok(&check_runs(vec![circleci(32, "failure", "09:21")])),
                no_statuses(),
                ok(&check_runs(vec![circleci(33, "failure", "09:31")])),
                no_statuses(),
            ],
            counted(3, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
                check_runs_line(REPO, &h1, 1),
                statuses_line(REPO, &h1, 1),
                check_runs_line(REPO, &h2, 1),
                statuses_line(REPO, &h2, 1),
                check_runs_line(REPO, &h3, 1),
                statuses_line(REPO, &h3, 1),
            ],
        ),
        (
            "statuses alone: a failure then a success on the merged head",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                no_check_runs(),
                ok(&statuses(vec![
                    status(2, "success", "10:10"),
                    status(1, "failure", "10:00"),
                ])),
                ok(&commits(&[OID_110.to_string()])),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
            ],
        ),
        (
            "the walk stops at the first witnessed green head: a later head is never read",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(3, OID_110, "success", "10:00"),
                    run(2, &h2, "failure", "09:20"),
                    run(1, &h1, "success", "09:10"),
                ])),
                no_check_runs(),
                ok(&statuses(vec![status(1, "success", "10:05")])),
                ok(&commits(&[h1.clone(), h2.clone(), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
                check_runs_line(REPO, &h1, 1),
                statuses_line(REPO, &h1, 1),
            ],
        ),
        (
            "another app's failure among a hidden-attempt head's check runs is another \
                 reporter too, and that head's check runs are not read twice",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "cancelled", "09:10"),
                ])),
                no_check_runs(),
                no_statuses(),
                ok(&check_runs(vec![circleci(31, "failure", "09:11")])),
                ok(&commits(&[h1.clone(), OID_110.to_string()])),
                no_statuses(),
            ],
            counted(1, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                check_runs_line(REPO, &h1, 1),
                commits_line(REPO, 1),
                statuses_line(REPO, &h1, 1),
            ],
        ),
        (
            "N4 blind: a force-pushed pull request with no Actions run and another app on the \
                 merged head",
            force_pushed(),
            vec![
                ok(&runs(vec![])),
                ok(&check_runs(vec![circleci(31, "failure", "09:30")])),
                no_statuses(),
            ],
            ci_kind("forcepushedotherreporter"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "N4 counting: a force-pushed pull request with Actions runs reaches its replaced \
                 head through them, and the merged head's re-run app failure counts there",
            force_pushed(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "failure", "09:10"),
                ])),
                ok(&check_runs(vec![
                    circleci(32, "success", "10:05"),
                    circleci(31, "failure", "10:01"),
                ])),
                no_statuses(),
                ok(&commits(&[OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            counted(2, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
                check_runs_line(REPO, &h1, 1),
                statuses_line(REPO, &h1, 1),
            ],
        ),
        (
            "N3: another app's check run and a status only after the merge change nothing, \
                 even force-pushed with no Actions run",
            force_pushed(),
            vec![
                ok(&runs(vec![])),
                ok(&check_runs(vec![circleci(31, "failure", "10:31")])),
                ok(&statuses(vec![status(1, "failure", "10:31")])),
            ],
            ci_kind("nochecks"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "F8: an Actions-only pull request whose merged head has four pages of check runs",
            no_edit(),
            vec![
                merged_pass(),
                more(&check_runs(vec![actions_pass()])),
                more(&check_runs(vec![actions_pass()])),
                more(&check_runs(vec![actions_pass()])),
            ],
            ci_kind("capped"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                check_runs_line(REPO, OID_110, 2),
                check_runs_line(REPO, OID_110, 3),
            ],
        ),
        (
            "the merged head's check runs continue from the cross-check's pages",
            no_edit(),
            vec![
                ok(&runs(vec![])),
                more(&check_runs(vec![actions_pass()])),
                merged_pass(),
                no_check_runs(),
                no_statuses(),
            ],
            counted(0, true),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                runs_line(false, 1),
                check_runs_line(REPO, OID_110, 2),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "a status whose instant is not one",
            no_edit(),
            vec![
                merged_pass(),
                no_check_runs(),
                ok(&statuses(vec![with(
                    status(1, "success", "10:05"),
                    "created_at",
                    json!("yesterday"),
                )])),
            ],
            ci_kind("unreadable"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "a status in a state GitHub does not document (a commit list follows for a read \
                 that would take it as another reporter)",
            no_edit(),
            vec![
                merged_pass(),
                no_check_runs(),
                ok(&statuses(vec![status(1, "stale", "10:05")])),
                ok(&commits(&[OID_110.to_string()])),
            ],
            ci_kind("unreadable"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "two statuses sharing an id on the merged head",
            no_edit(),
            vec![
                merged_pass(),
                no_check_runs(),
                ok(&statuses(vec![
                    status(1, "success", "10:10"),
                    status(1, "failure", "10:00"),
                ])),
                ok(&commits(&[OID_110.to_string()])),
            ],
            ci_kind("unreadable"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
            ],
        ),
        (
            "a commit list naming one commit twice (its head's reads follow for a walk that \
                 would judge it twice)",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, &h1, "failure", "09:10"),
                ])),
                ok(&check_runs(vec![circleci(31, "success", "10:01")])),
                no_statuses(),
                ok(&commits(&[h1.clone(), h1.clone(), OID_110.to_string()])),
                no_check_runs(),
                no_statuses(),
            ],
            ci_kind("unreadable"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                commits_line(REPO, 1),
            ],
        ),
        (
            "a fourth page of the merged head's statuses",
            no_edit(),
            vec![
                merged_pass(),
                no_check_runs(),
                more(&statuses(vec![])),
                more(&statuses(vec![])),
                more(&statuses(vec![])),
            ],
            ci_kind("capped"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 2),
                statuses_line(REPO, OID_110, 3),
            ],
        ),
    ];
    assert_pr110_cases(cases).await;
}

#[tokio::test]
async fn a_read_withheld_for_another_reporter_after_a_force_push_is_logged_by_its_kind() {
    let capture = ThreadLogCapture::start();
    let (read, _) = read_pr110(
        &on_pr110(|pr| pr["forcePushes"]["totalCount"] = json!(1)),
        vec![
            ok(&runs(vec![])),
            ok(&check_runs(vec![check_run(
                31,
                "circleci",
                9,
                "failure",
                Some("09:30"),
            )])),
            no_statuses(),
        ],
    )
    .await;
    log::info!(
        "{}",
        event_line("github project ci fetch", &staged_ci_detail(&read))
    );
    let lines = capture
        .lines()
        .into_iter()
        .filter(|l| !l.starts_with("github read:"))
        .collect::<Vec<_>>();
    assert!(
        has_tokens(
            &lines[0],
            "ci_forcepushednoactions=0 ci_forcepushedotherreporter=1 ci_capped=0"
        ),
        "the kind is counted: {}",
        lines[0]
    );
}

#[tokio::test]
async fn a_head_the_batch_cannot_describe_is_unreadable_and_asks_nothing() {
    let draft = |events: Value| {
        on_pr110(move |pr| {
            pr["draftEvents"]["nodes"] = events.clone();
        })
    };
    let cases: Vec<CiCase> = vec![
        (
            "m9: a createdAt that is not an instant",
            on_pr110(|pr| pr["createdAt"] = json!("2026-08-17")),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ),
        (
            "m9: a draft event whose instant is not one",
            draft(json!([{ "__typename": "ReadyForReviewEvent", "createdAt": "yesterday" }])),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ),
        (
            "T: two ready events in a row",
            draft(json!([
                { "__typename": "ReadyForReviewEvent", "createdAt": at("09:10") },
                { "__typename": "ReadyForReviewEvent", "createdAt": at("09:20") }
            ])),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ),
        (
            "a head without its branch name",
            on_pr110(|pr| {
                pr.as_object_mut().unwrap().remove("headRefName");
            }),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ),
        (
            "a head without its force-push count",
            on_pr110(|pr| {
                pr.as_object_mut().unwrap().remove("forcePushes");
            }),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ),
    ];
    assert_pr110_cases(cases).await;
}

#[tokio::test]
async fn hostile_repository_sha_and_branch_segments_never_reach_a_request() {
    let mut cases: Vec<CiCase> = vec![
        (
            "a merged head that is a path, not a commit",
            on_pr110(|pr| pr["headRefOid"] = json!("../../../user/installations")),
            vec![ok(&runs(vec![]))],
            ci_kind("unreadable"),
            vec![runs_line(true, 1)],
        ),
        (
            "a merged head in upper case",
            on_pr110(|pr| pr["headRefOid"] = json!(OID_110.to_uppercase())),
            vec![ok(&runs(vec![]))],
            ci_kind("unreadable"),
            vec![runs_line(true, 1)],
        ),
        (
            "a run's head that is a path",
            no_edit(),
            vec![
                ok(&runs(vec![
                    run(2, OID_110, "success", "10:00"),
                    run(1, "../../../user", "cancelled", "09:10"),
                ])),
                no_check_runs(),
                no_statuses(),
            ],
            ci_kind("unreadable"),
            vec![
                runs_line(true, 1),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
        (
            "a branch carrying query syntax, a path and non-ASCII text",
            on_pr110(|pr| {
                pr["headRefName"] = json!(
                    "evil&created=*..9999-12-31T00:00:00Z&per_page=1#/../../user/installations?x= ü"
                );
            }),
            vec![ok(&runs(vec![])), no_check_runs(), no_statuses()],
            ci_kind("nochecks"),
            vec![
                format!(
                    "GET {REPO}/actions/runs?branch=evil%26created%3D%2A..9999-12-31T00%3A00\
                         %3A00Z%26per_page%3D1%23%2F..%2F..%2Fuser%2Finstallations%3Fx%3D%20\
                         %C3%BC&created=*..2026-08-17T10%3A30%3A00Z&per_page=100&page=1 HTTP/1.1"
                ),
                check_runs_line(REPO, OID_110, 1),
                statuses_line(REPO, OID_110, 1),
            ],
        ),
    ];
    for repository in [
        "flowgauge-labs/..",
        "flowgauge-labs/.",
        "flowgauge-labs/a b",
        "flowgauge-labs/x?y",
        "flowgauge-labs/x/../../user",
        "flowgauge-labs/",
        "../flow-metrics-dashboard",
        "evil.example/flow-metrics-dashboard",
        "flowgauge-labs/%2e%2e",
        &format!("flowgauge-labs/{}", "r".repeat(101)),
    ] {
        let repository = repository.to_string();
        cases.push((
            "a repository name that is not one",
            Box::new(move |key, body| {
                if key == "itemsPage2" {
                    page2_item(body, "PVTI_renamed")["content"]["closedByPullRequestsReferences"]
                        ["nodes"][0]["repository"]["nameWithOwner"] = json!(repository);
                }
            }),
            vec![],
            ci_kind("unreadable"),
            vec![],
        ));
    }
    assert_pr110_cases(cases).await;
}

#[tokio::test]
async fn a_refused_or_unparseable_ci_read_leaves_that_pull_request_unreadable() {
    let message = json!({ "message": "refused" });
    let mut cases: Vec<CiCase> = [403, 404, 422, 500, 502]
        .into_iter()
        .map(|status| -> CiCase {
            (
                "a refusal that is not a rate limit",
                no_edit(),
                vec![json_response(status, &message)],
                ci_kind("unreadable"),
                vec![runs_line(true, 1)],
            )
        })
        .collect();
    for body in [
        json!({ "workflow_runs": "none" }),
        Value::Null,
        json!({ "workflow_runs": [with(run(1, OID_110, "success", "10:00"), "check_suite_id", Value::Null)] }),
        json!({ "workflow_runs": [with(run(1, OID_110, "success", "10:00"), "created_at", json!("today"))] }),
    ] {
        cases.push((
            "an answer that is not the documented shape",
            no_edit(),
            vec![ok(&body)],
            ci_kind("unreadable"),
            vec![runs_line(true, 1)],
        ));
    }
    cases.push((
        "a later read refused",
        no_edit(),
        vec![ok(&runs(vec![])), json_response(404, &message)],
        ci_kind("unreadable"),
        vec![runs_line(true, 1), check_runs_line(REPO, OID_110, 1)],
    ));
    assert_pr110_cases(cases).await;

    // One pull request's refusal costs its own evidence alone.
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[PR81_ANSWER] = json_response(404, &message);
    answers.drain(PR81_ANSWER + 1..PR81_ANSWER + 3);
    let read = fetch_project(&queued_http_server(answers).base, &connected_session())
        .await
        .0
        .expect("the Project loads");
    assert_eq!(ci_of(&read, "PR_81"), ci_kind("unreadable"));
    assert_eq!(ci_of(&read, "PR_82"), counted(0, true));
    assert_eq!(ci_of(&read, "PR_110"), ci_kind("nochecks"));

    // A dead credential still refuses the whole load, and is dropped.
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[PR110_ANSWER] = json_response(401, &message);
    let state = connected_session();
    let (read, _) = fetch_project(&queued_http_server(answers).base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::AuthRevoked));
    assert!(lock_field(&state.cell).current.is_none());
}

#[tokio::test]
async fn a_dropped_connection_fails_the_project_ci_read_as_a_network_error() {
    // The server closes after the scripted answers, so the read never lands.
    let (read, _) = read_pr110(&no_edit(), vec![]).await;
    assert_eq!(read.err(), Some(GithubFailure::NetworkError));
}

#[tokio::test]
async fn a_rate_limit_on_a_ci_read_leaves_it_and_every_later_pull_request_budget_exhausted() {
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |_, _| {});
    answers.truncate(PR81_ANSWER);
    answers.push(json_response_with_header(
        403,
        "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758003600",
        &json!({ "message": "API rate limit exceeded" }),
    ));
    // Scripted, so a read after the limit would be answered rather than refused.
    answers.push(ok(&runs(vec![])));
    let server = queued_http_server(answers);
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let read = read.expect("a spent REST budget never refuses the Project read");
    // 1758003600 seconds after the epoch, by `date -u -r 1758003600`.
    let exhausted = json!({ "kind": "budgetexhausted", "reset": "2025-09-16T06:20:00Z" });
    assert_eq!(ci_of(&read, "PR_73"), counted(1, true));
    for id in ["PR_81", "PR_82", "PR_110"] {
        assert_eq!(ci_of(&read, id), exhausted, "{id}");
    }
    assert_eq!(
        server.raw_requests().len(),
        15,
        "nothing is asked for after the limit"
    );
    assert_eq!(
        read.settled,
        ["PR_73"],
        "a budget verdict travels only in the final answer, never in a batch"
    );
    assert_eq!(
        serde_json::to_value(&read).unwrap()["ciBudgetReset"],
        json!("2025-09-16T06:20:00Z"),
        "and the final answer names when the budget comes back"
    );
    assert_eq!(
        reverts_of(&read, "PR_81").as_array().map(Vec::len),
        Some(2),
        "the reverts are untouched"
    );

    // A secondary limit names only how long to wait.
    let lower = format!("{}Z", &iso_utc_from_epoch_ms(now_ms() + 120_000)[..19]);
    let (read, requests) = read_pr110(
        &no_edit(),
        vec![json_response_with_header(
            429,
            "retry-after: 120",
            &json!({ "message": "secondary rate limit" }),
        )],
    )
    .await;
    let upper = format!("{}Z", &iso_utc_from_epoch_ms(now_ms() + 120_000)[..19]);
    let ci = ci_of(&read.expect("the Project loads"), "PR_110");
    let reset = ci["reset"].as_str().unwrap_or_default().to_string();
    assert_eq!(ci["kind"], "budgetexhausted");
    assert!(
        github_instant(&json!(reset)).is_some() && lower <= reset && reset <= upper,
        "the wait GitHub named, from now: {reset}"
    );
    assert_eq!(requests, vec![runs_line(true, 1)]);
}

// A verdict the batch already settled owes no request, so a spent budget leaves it as it is;
// only a pull request whose reads are still owed is BudgetExhausted.
#[tokio::test]
async fn a_spent_budget_leaves_a_verdict_the_batch_settled_as_it_is() {
    let fixture = project_fixture();
    let exhausted = json!({ "kind": "budgetexhausted", "reset": "2025-09-16T06:20:00Z" });
    type PullEdit = fn(&mut Value);
    let settled: Vec<(&str, PullEdit)> = vec![
        ("capped", |pr| {
            pr["draftEvents"]["pageInfo"]["hasNextPage"] = json!(true);
        }),
        ("unreadable", |pr| {
            pr.as_object_mut().unwrap().remove("headRefName");
        }),
    ];
    for (kind, edit) in settled {
        let mut answers = project_answers(&fixture, |key, body| {
            if key == "revertBatch1" {
                edit(batch_pull(body, "PR_82"));
            }
        });
        // The limit answers PR_81's first read, before PR_82's turn.
        answers.truncate(PR81_ANSWER);
        answers.push(json_response_with_header(
            403,
            "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758003600",
            &json!({ "message": "API rate limit exceeded" }),
        ));
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session())
            .await
            .0
            .expect("the Project loads");
        assert_eq!(ci_of(&read, "PR_73"), counted(1, true), "{kind}");
        assert_eq!(ci_of(&read, "PR_81"), exhausted, "{kind}: the limited read");
        assert_eq!(
            ci_of(&read, "PR_82"),
            ci_kind(kind),
            "the batch settled it before its turn"
        );
        assert_eq!(
            ci_of(&read, "PR_110"),
            exhausted,
            "{kind}: a later pull request still owed its reads"
        );
        assert_eq!(server.raw_requests().len(), 15, "{kind}");
    }
}

#[tokio::test]
async fn an_answer_leaving_less_than_the_reserve_stops_the_ci_reads_after_it() {
    let fixture = project_fixture();
    let reserve = |remaining: u32| {
        let mut answers = project_answers(&fixture, |_, _| {});
        // PR_73's last read: its merged head's statuses.
        answers[PR81_ANSWER - 1] = json_response_with_header(
            200,
            &format!("x-ratelimit-remaining: {remaining}\r\nx-ratelimit-reset: 1758003600"),
            &fixture["responses"]["pr73Statuses"],
        );
        queued_http_server(answers)
    };
    let server = reserve(49);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("the Project loads");
    assert_eq!(
        ci_of(&read, "PR_73"),
        counted(1, true),
        "the answer in hand is judged"
    );
    for id in ["PR_81", "PR_82", "PR_110"] {
        assert_eq!(
            ci_of(&read, id),
            json!({ "kind": "budgetexhausted", "reset": "2025-09-16T06:20:00Z" }),
            "{id}"
        );
    }
    assert_eq!(server.raw_requests().len(), 14);

    let server = reserve(50);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("the Project loads");
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(server.raw_requests().len(), 24, "fifty left is enough");
}

// ---- T15: the retry of what a spent budget left unread ----------------------------
//
// The read below spends the REST budget on PR_81's first CI read: PR_73 is judged, and PR_81,
// PR_82 and PR_110 are owed. A retry asks for the installations page and then for what is
// owed alone, in the read's order.

const PR82_ANSWER: usize = 17;
const LATER_RESET: &str = "2025-09-16T07:20:00Z";

// The retry's result for PR_81, PR_82 and PR_110 with the verdicts the fixture hands the page.
fn settled_retry(fixture: &Value) -> Value {
    json!({
        "projectId": fixture["expected"]["projectId"],
        "ciPermissions": { "checksMissing": [], "actionsMissing": [], "statusesMissing": [] },
        "ciBudgetReset": null,
        "updates": [
            { "id": "PR_81", "ci": expected_ci(fixture, "PR_81") },
            { "id": "PR_82", "ci": expected_ci(fixture, "PR_82") },
            { "id": "PR_110", "ci": expected_ci(fixture, "PR_110") }
        ]
    })
}

#[tokio::test]
async fn a_read_names_when_the_spent_budget_comes_back() {
    let state = connected_session();
    let read = read_until_exhausted(&state, None).await;
    assert_eq!(
        serde_json::to_value(&read).unwrap()["ciBudgetReset"],
        json!(RESET),
        "the earliest reset among the budget-exhausted pull requests"
    );
    assert_eq!(
        pending_ids(&state),
        Some(vec!["PR_81".into(), "PR_82".into(), "PR_110".into()]),
        "and the read remembers what it left owed, in its own order"
    );
}

#[tokio::test]
async fn a_retry_reads_only_the_exhausted_pull_requests_and_returns_their_updates() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;

    let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, progress) = retry_with(&server.base, &state, None).await;
    assert_eq!(
        serde_json::to_value(retry.expect("the retry settles")).unwrap(),
        settled_retry(&fixture)
    );
    let requests = request_lines(&server);
    assert_eq!(requests.len(), 11, "{requests:?}");
    assert_eq!(requests[0], installations_line(), "permissions first");
    assert!(
        requests[1..].iter().all(|r| r.starts_with("GET /repos/")),
        "then the owed CI reads alone, and no GraphQL item or batch read: {requests:?}"
    );
    assert!(
        !requests.iter().any(|r| r.contains("73-reopen-fix")),
        "PR_73 was judged by the read and is not asked for again: {requests:?}"
    );
    assert_eq!(
        progress,
        (1..=3)
            .map(|n| ("checks".to_string(), n, 3))
            .collect::<Vec<_>>()
    );
    assert_eq!(pending_ids(&state), None, "nothing is owed any more");

    let again = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, _) = retry_with(&again.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::NothingPending));
    assert!(again.raw_requests().is_empty());
}

#[tokio::test]
async fn a_retry_merges_into_the_cache() {
    let fixture = project_fixture();
    let tmp = TempDir::new("ci-cache-retry");
    let path = ci_cache_in(&tmp);
    write_json(
        &path,
        &ci_cache_body(LOGIN, &[], json!({ "PR_other": other_entry() })),
    );
    let state = connected_session();
    read_until_exhausted(&state, Some(&path)).await;
    let entries = fixture_ci_entries();
    // Another read saved PR_81's verdict meanwhile.
    write_json(
        &path,
        &ci_cache_body(
            LOGIN,
            &[],
            json!({
                "PR_other": other_entry(),
                "PR_73": entries["PR_73"].clone(),
                "PR_81": entries["PR_81"].clone()
            }),
        ),
    );

    let server = queued_http_server(retry_answers(&fixture, PR82_ANSWER));
    let (retry, _) = retry_with(&server.base, &state, Some(&path)).await;
    let detail = ci_retry_detail(&retry);
    assert_eq!(
        serde_json::to_value(retry.expect("the retry settles")).unwrap(),
        settled_retry(&fixture),
        "PR_81's saved verdict is reused"
    );
    assert_eq!(rest_ci_reads(&server), 7, "no request for PR_81");
    assert!(has_tokens(&detail, "ci_cached=1"), "{detail}");
    assert_eq!(
        read_saved(&path),
        ci_cache_body(
            LOGIN,
            &[],
            with_entry(read_ci_entries(), "PR_other", other_entry())
        ),
        "the retry adds its verdicts and removes none it did not settle"
    );
}

#[tokio::test]
async fn a_read_without_exhaustion_clears_the_pending_set() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;
    assert!(pending_ids(&state).is_some());

    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let read = fetch_project(&server.base, &state).await.0;
    assert_eq!(
        serde_json::to_value(read.expect("the Project loads")).unwrap()["ciBudgetReset"],
        Value::Null
    );
    assert_eq!(pending_ids(&state), None);

    let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, _) = retry_with(&server.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::NothingPending));
    assert!(server.raw_requests().is_empty());
}

#[tokio::test]
async fn disconnect_clears_the_pending_set() {
    let state = connected_session();
    read_until_exhausted(&state, None).await;
    assert!(pending_ids(&state).is_some());
    disconnect_impl(&state, None);
    assert_eq!(pending_ids(&state), None);
}

#[tokio::test]
async fn a_retry_with_nothing_pending_sends_nothing() {
    let fixture = project_fixture();
    let state = connected_session();
    let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, progress) = retry_with(&server.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::NothingPending));
    assert!(server.raw_requests().is_empty() && progress.is_empty());
}

// A retry with work owed reaches the credential: a token that lapsed since the read that left the
// work is refused locally, so the retry asks GitHub nothing.
#[tokio::test]
async fn a_retry_read_without_a_live_credential_asks_nothing() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
    let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, progress) = retry_with(&server.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::AuthExpired));
    assert!(server.raw_requests().is_empty() && progress.is_empty());
}

#[tokio::test]
async fn a_retry_that_runs_out_again_keeps_what_is_still_owed() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;

    let mut answers = retry_answers(&fixture, PR81_ANSWER);
    answers.truncate(4);
    answers.push(rate_limited(RESET_S + 3600));
    let server = queued_http_server(answers);
    let (retry, _) = retry_with(&server.base, &state, None).await;
    assert_eq!(
        serde_json::to_value(retry.expect("a spent budget never refuses the retry")).unwrap(),
        json!({
            "projectId": fixture["expected"]["projectId"],
            "ciPermissions": {
                "checksMissing": [],
                "actionsMissing": [],
                "statusesMissing": []
            },
            "ciBudgetReset": LATER_RESET,
            "updates": [
                { "id": "PR_81", "ci": expected_ci(&fixture, "PR_81") },
                { "id": "PR_82", "ci": budget_exhausted(LATER_RESET) },
                { "id": "PR_110", "ci": budget_exhausted(LATER_RESET) }
            ]
        })
    );
    assert_eq!(server.raw_requests().len(), 5, "nothing after the limit");
    assert_eq!(
        pending_ids(&state),
        Some(vec!["PR_82".into(), "PR_110".into()])
    );

    let server = queued_http_server(retry_answers(&fixture, PR82_ANSWER));
    let (retry, _) = retry_with(&server.base, &state, None).await;
    let settled = serde_json::to_value(retry.expect("the retry settles")).unwrap();
    assert_eq!(
        settled["updates"],
        json!([
            { "id": "PR_82", "ci": expected_ci(&fixture, "PR_82") },
            { "id": "PR_110", "ci": expected_ci(&fixture, "PR_110") }
        ])
    );
    assert_eq!(settled["ciBudgetReset"], Value::Null);
    let requests = request_lines(&server);
    assert_eq!(requests.len(), 8, "{requests:?}");
    assert!(
        !requests.iter().any(|r| r.contains("81-restore-status")),
        "PR_81 settled on the first retry: {requests:?}"
    );
    assert_eq!(pending_ids(&state), None);
}

// The stop lands once PR_81's verdict is saved and before the next owed read: that verdict
// stays in the file, and nothing after the stop writes, which the write's own fence covers.
#[tokio::test]
async fn a_cancelled_or_superseded_retry_returns_no_updates_and_saves_nothing_after_the_stop() {
    let fixture = project_fixture();
    type Stop = fn(&GithubSession);
    let stops: [(GithubFailure, Stop); 2] = [
        (GithubFailure::Cancelled, cancel_project_pull),
        (GithubFailure::Superseded, |state| {
            start_project_pull(state);
        }),
    ];
    for (kind, stop) in stops {
        let tmp = TempDir::new("ci-cache-retry-fence");
        let path = ci_cache_in(&tmp);
        let state = connected_session();
        read_until_exhausted(&state, Some(&path)).await;

        let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
        let retry = ci_retry_impl(&client(), &server.base, &state, Some(&path), &|p| {
            if p.loaded == 1 {
                stop(&state);
            }
        })
        .await;
        assert_eq!(retry.err(), Some(kind));
        assert_eq!(
            server.raw_requests().len(),
            4,
            "{kind}: the installations page and PR_81's three reads, and no more"
        );
        assert_eq!(
            read_json(&path),
            ci_cache_body(
                LOGIN,
                &[],
                json!({
                    "PR_73": fixture_ci_entries()["PR_73"].clone(),
                    "PR_81": fixture_ci_entries()["PR_81"].clone()
                })
            ),
            "{kind}: PR_81's verdict stays and the retry saves nothing after the stop"
        );
        assert_eq!(
            pending_ids(&state),
            Some(vec!["PR_81".into(), "PR_82".into(), "PR_110".into()]),
            "{kind}: what was owed is still owed"
        );
    }
}

#[tokio::test]
async fn a_retry_after_a_reconnect_refuses_the_old_pending_set() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;
    sign_in_again(&state);
    let server = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, progress) = retry_with(&server.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::NothingPending));
    assert!(server.raw_requests().is_empty() && progress.is_empty());
}

// A refused retry takes nothing from a read: it stamps no generation, so the read in flight is
// not superseded.
#[tokio::test]
async fn a_refused_retry_leaves_a_read_in_flight_alone() {
    let fixture = project_fixture();
    let state = std::sync::Arc::new(connected_session());
    read_until_exhausted(&state, None).await;
    sign_in_again(&state);
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(3));
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;

    let refused = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
    let (retry, _) = retry_with(&refused.base, &state, None).await;
    assert_eq!(retry.err(), Some(GithubFailure::NothingPending));
    assert!(refused.raw_requests().is_empty());

    server.release();
    let read = pull.await.unwrap();
    assert_eq!(
        serde_json::to_value(read.expect("the read in flight still completes")).unwrap(),
        expected_read(&fixture)
    );
}

// GitHub answering 401 to either of the retry's reads ends it in the refusal and drops the
// credential, as on a read. Like a read, a refused retry leaves the pending set in memory, but
// the dropped credential moved the epoch on, so no later retry can spend a sign-in on it.
#[tokio::test]
async fn a_retry_refused_as_revoked_drops_the_credential() {
    let fixture = project_fixture();
    let revoked = json_response(401, &json!({ "message": "Bad credentials" }));
    let cases = [
        ("installations", vec![revoked.clone()]),
        (
            "ci read",
            vec![
                project_answers(&fixture, |_, _| {})[INSTALLATIONS_ANSWER].clone(),
                revoked,
            ],
        ),
    ];
    for (what, answers) in cases {
        let state = connected_session();
        read_until_exhausted(&state, None).await;
        let server = queued_http_server(answers);
        let (retry, _) = retry_with(&server.base, &state, None).await;
        assert_eq!(retry.err(), Some(GithubFailure::AuthRevoked), "{what}");
        assert!(
            lock_field(&state.cell).current.is_none(),
            "{what}: a credential GitHub refused is not still held after the retry"
        );
        assert_eq!(
            pending_ids(&state),
            Some(vec!["PR_81".into(), "PR_82".into(), "PR_110".into()]),
            "{what}: the set stays as the read left it"
        );
        sign_in_again(&state);
        let again = queued_http_server(retry_answers(&fixture, PR81_ANSWER));
        let (retry, _) = retry_with(&again.base, &state, None).await;
        assert_eq!(retry.err(), Some(GithubFailure::NothingPending), "{what}");
        assert!(again.raw_requests().is_empty(), "{what}");
    }
}

fn fallback_installations(permissions: Value) -> AnswerEdit {
    Box::new(move |key, body| {
        if key == "installations" {
            *body = installations_body(&[
                ("flowgauge-labs", every_grant()),
                ("Fallback-Labs", permissions.clone()),
            ]);
        }
        if key == "itemsPage2" {
            page2_item(body, "PVTI_renamed")["content"]["closedByPullRequestsReferences"]
                ["nodes"][0]["repository"]["nameWithOwner"] =
                json!("fallback-labs/flow-metrics-dashboard");
        }
    })
}

#[tokio::test]
async fn an_account_without_the_actions_read_is_judged_on_check_runs_per_commit() {
    let repo = "/repos/fallback-labs/flow-metrics-dashboard";
    let (h1, h2) = (head(1), head(2));
    let edit = |force_pushes: u64| -> AnswerEdit {
        let installations = fallback_installations(json!({ "checks": "read", "statuses": "read" }));
        Box::new(move |key, body| {
            installations(key, body);
            if key == "revertBatch1" {
                let pr = batch_pull(body, "PR_110");
                pr["draftEvents"]["nodes"] = json!([
                    { "__typename": "ReadyForReviewEvent", "createdAt": at("09:30") }
                ]);
                pr["forcePushes"]["totalCount"] = json!(force_pushes);
            }
        })
    };
    let circleci =
        |id, conclusion, started| check_run(id, "circleci", 1, conclusion, Some(started));
    let cases: Vec<CiCase> = vec![
        (
            "U: a pass made while a draft never witnesses; a later head's failed attempt and \
                 its pass after the ready event do",
            edit(0),
            vec![
                ok(&commits(&[h1.clone(), h2.clone(), OID_110.to_string()])),
                ok(&check_runs(vec![
                    circleci(2, "success", "09:20"),
                    circleci(1, "failure", "09:05"),
                ])),
                ok(&check_runs(vec![
                    circleci(4, "success", "09:40"),
                    circleci(3, "failure", "09:35"),
                ])),
                ok(&check_runs(vec![circleci(5, "success", "10:00")])),
                ok(&json!([])),
            ],
            counted(2, true),
            vec![
                commits_line(repo, 1),
                check_runs_line(repo, &h1, 1),
                check_runs_line(repo, &h2, 1),
                check_runs_line(repo, OID_110, 1),
                statuses_line(repo, OID_110, 1),
            ],
        ),
        (
            "a commit status on the merged head reads every other commit's statuses, and a \
                 failed one counts there",
            edit(0),
            vec![
                ok(&commits(&[h1.clone(), OID_110.to_string()])),
                ok(&check_runs(vec![])),
                ok(&check_runs(vec![])),
                ok(&statuses(vec![status(2, "success", "10:00")])),
                ok(&statuses(vec![status(1, "failure", "09:40")])),
            ],
            counted(1, true),
            vec![
                commits_line(repo, 1),
                check_runs_line(repo, &h1, 1),
                check_runs_line(repo, OID_110, 1),
                statuses_line(repo, OID_110, 1),
                statuses_line(repo, &h1, 1),
            ],
        ),
        (
            "a commit status posted on the merged head only after the merge reads no other \
                 commit's statuses",
            edit(0),
            vec![
                ok(&commits(&[h1.clone(), OID_110.to_string()])),
                ok(&check_runs(vec![circleci(1, "failure", "09:40")])),
                ok(&check_runs(vec![circleci(2, "success", "10:00")])),
                ok(&statuses(vec![status(3, "failure", "10:31")])),
            ],
            counted(1, true),
            vec![
                commits_line(repo, 1),
                check_runs_line(repo, &h1, 1),
                check_runs_line(repo, OID_110, 1),
                statuses_line(repo, OID_110, 1),
            ],
        ),
        (
            "two statuses sharing an id on the merged head",
            edit(0),
            vec![
                ok(&commits(&[OID_110.to_string()])),
                ok(&check_runs(vec![circleci(1, "success", "10:00")])),
                ok(&statuses(vec![
                    status(1, "failure", "10:00"),
                    status(1, "success", "10:10"),
                ])),
            ],
            ci_kind("unreadable"),
            vec![
                commits_line(repo, 1),
                check_runs_line(repo, OID_110, 1),
                statuses_line(repo, OID_110, 1),
            ],
        ),
        (
            "a force-pushed pull request's commit list no longer holds the replaced heads",
            edit(1),
            vec![],
            ci_kind("forcepushednoactions"),
            vec![],
        ),
    ];
    assert_pr110_cases(cases).await;
}

// An account withholding the Checks read leaves its pull requests without CI evidence,
// asks nothing for them, and leaves everything else whole.
#[tokio::test]
async fn an_account_without_the_checks_read_has_no_ci_evidence_and_keeps_its_reverts() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |key, body| {
        if key == "installations" {
            *body = installations_body(&[("FlowGauge-Labs", json!({ "actions": "read" }))]);
        }
    }));
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("the Project loads");
    let mut expected = expected_read(&fixture);
    expected["ciPermissions"] = json!({
        "checksMissing": ["FlowGauge-Labs"],
        "actionsMissing": [],
        "statusesMissing": ["FlowGauge-Labs"]
    });
    without_ci(&mut expected);
    assert_eq!(serde_json::to_value(&read).unwrap(), expected);
    assert_eq!(
        server.raw_requests().len(),
        11,
        "no CI evidence read is sent"
    );
}

// An account withholding the Commit statuses read, with Checks and Actions granted, has
// no CI evidence either: its statuses could hold the failures, so no rate is read without them.
#[tokio::test]
async fn an_account_without_the_commit_statuses_read_has_no_ci_evidence() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |key, body| {
        if key == "installations" {
            *body = installations_body(&[(
                "FlowGauge-Labs",
                json!({ "checks": "read", "actions": "read" }),
            )]);
        }
    }));
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("the Project loads");
    let mut expected = expected_read(&fixture);
    expected["ciPermissions"] = json!({
        "checksMissing": [],
        "actionsMissing": [],
        "statusesMissing": ["FlowGauge-Labs"]
    });
    without_ci(&mut expected);
    assert_eq!(serde_json::to_value(&read).unwrap(), expected);
    assert_eq!(
        server.raw_requests().len(),
        11,
        "no CI evidence read is sent"
    );
}
