use super::*;
use crate::github::project::{
    cancel_project_pull, project_ci_fetch_impl, project_fetch_impl, project_merged_fetch_impl,
};
use crate::github::test_support::{
    aggregate_answers, aggregate_refs, client, connected_session, engineering_flow_answers,
    engineering_flow_fixture, engineering_flow_refs, every_grant, expected_read, fetch_project,
    github_read_lines, installations_body, json_response_with_header, project_answers,
    project_fixture, queued_http_server, read_count, read_field, read_keys, read_with,
    repository_fixture, repository_inventory_answers, repository_issue_answers, request_line,
    usage_pull_request_answers, usage_pull_request_fixture, with_aggregate_budget, without_ci,
    HeldServer, INSTALLATIONS_ANSWER, LOGIN, PROJECT_REF, READ_LINE_KEYS, TOKEN,
};
use crate::test_support::{json_response, ThreadLogCapture};
use serde_json::json;
use std::time::Duration;

#[tokio::test(start_paused = true)]
#[should_panic(expected = "held request did not arrive within 10 seconds")]
async fn held_request_wait_reports_an_absent_request() {
    let server = HeldServer {
        base: String::new(),
        requests: std::sync::Arc::new(Mutex::new(Vec::new())),
        received: std::sync::Arc::new(AtomicBool::new(false)),
        release: std::sync::Arc::new(AtomicBool::new(false)),
    };

    tokio::time::timeout(Duration::from_secs(11), server.wait_received())
        .await
        .expect("held request fixture itself remained unbounded");
}

// ---- the `github read:` line: every read's true request count -----------------------------

#[tokio::test]
async fn every_github_read_logs_the_requests_the_server_received() {
    let capture = ThreadLogCapture::start();
    let mut received: Vec<(&str, usize)> = Vec::new();

    // Each Project stage counts only its own requests on the one server.
    let server = queued_http_server(project_answers(&project_fixture(), |_, _| {}));
    let state = connected_session();
    project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {})
        .await
        .expect("the core loads");
    let core = server.raw_requests().len();
    project_merged_fetch_impl(&client(), &server.base, &state)
        .await
        .expect("the merged stage loads");
    let merged = server.raw_requests().len();
    project_ci_fetch_impl(&client(), &server.base, &state, None, &|_| {})
        .await
        .expect("the CI stage loads");
    received.push(("project_fetch", core));
    received.push(("project_merged_fetch", merged - core));
    received.push(("project_ci_fetch", server.raw_requests().len() - merged));

    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    repository_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .expect("the repository loads");
    received.push(("repository_fetch", server.raw_requests().len()));

    let server = queued_http_server(aggregate_answers(false));
    repositories_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &aggregate_refs(),
        &|_| {},
    )
    .await
    .expect("the repositories load");
    received.push(("repositories_fetch", server.raw_requests().len()));

    let flow = engineering_flow_fixture();
    let pages: Vec<&Value> = flow["pages"].as_array().unwrap().iter().collect();
    let mut answers = engineering_flow_answers(&flow, &pages);
    // The installations read that follows the pages, answered without the deployments grant so
    // the change read ends there and sends nothing more.
    let mut installations = flow["changes"]["installations"].clone();
    installations["installations"][0]["permissions"] = json!({"metadata": "read"});
    answers.extend(with_aggregate_budget(vec![json_response(
        200,
        &installations,
    )]));
    let server = queued_http_server(answers);
    engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .expect("the engineering flow loads");
    received.push(("engineering_flow_fetch", server.raw_requests().len()));

    let server = queued_http_server(repository_inventory_answers(&repository_fixture()));
    repositories_impl(&client(), &server.base, &connected_session(), &|_| {})
        .await
        .expect("the inventory loads");
    received.push(("repositories", server.raw_requests().len()));

    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect("the pull requests load");
    received.push(("usage_pull_requests", server.raw_requests().len()));

    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), received.len(), "one line per read: {lines:?}");
    for (line, (op, requests)) in lines.iter().zip(&received) {
        assert_eq!(
            read_keys(line),
            READ_LINE_KEYS,
            "the keys, in order: {line}"
        );
        assert_eq!(read_field(line, "op"), *op, "the read's label: {line}");
        assert_eq!(read_field(line, "outcome"), "ok", "{line}");
        assert_eq!(
            read_count(line, "requests"),
            *requests,
            "the requests the server received: {line}"
        );
    }
}

#[tokio::test]
async fn a_cancelled_github_read_logs_cancelled_with_the_requests_it_made() {
    let capture = ThreadLogCapture::start();
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    let refused =
        repository_fetch_impl(&client(), &server.base, &state, 101, "R_REPOSITORY", &|p| {
            if p.phase == "details" && p.loaded == 13 {
                cancel_project_pull(&state);
            }
        })
        .await;
    assert_eq!(refused.unwrap_err(), GithubFailure::Cancelled);
    assert_eq!(server.raw_requests().len(), 5);
    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(read_field(&lines[0], "op"), "repository_fetch");
    assert_eq!(
        read_field(&lines[0], "outcome"),
        "cancelled",
        "{}",
        lines[0]
    );
    assert_eq!(
        read_count(&lines[0], "requests"),
        server.raw_requests().len(),
        "the requests made before the cancel: {}",
        lines[0]
    );
}

#[tokio::test]
async fn a_failed_github_read_logs_failed_with_no_failure_text_token_or_login() {
    const MARKER: &str = "SENTINEL-FAILURE-TEXT";
    let capture = ThreadLogCapture::start();
    let server = queued_http_server(vec![json_response(403, &json!({ "message": MARKER }))]);
    let result = usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await;
    let failure = result.expect_err("the read fails");
    assert_eq!(
        server.raw_requests().len(),
        1,
        "the read got as far as GitHub"
    );
    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(read_field(&lines[0], "outcome"), "failed", "{}", lines[0]);
    for secret in [MARKER, TOKEN, LOGIN, failure.to_string().as_str()] {
        assert!(
            !lines[0].contains(secret),
            "read line carries {secret}: {}",
            lines[0]
        );
    }
}

// The line's bytes as the log holds them, one per outcome. Only the wall-clock count is blanked.
#[tokio::test]
async fn github_read_lines_name_cancelled_superseded_and_failed() {
    let capture = ThreadLogCapture::start();
    let shape = |line: &str| {
        let (head, tail) = line
            .split_once("elapsed_ms=")
            .unwrap_or_else(|| panic!("no elapsed_ms in {line}"));
        format!(
            "{head}elapsed_ms=_{}",
            tail.trim_start_matches(|c: char| c.is_ascii_digit())
        )
    };

    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect("the pull requests load");

    for interrupt in [
        cancel_project_pull as fn(&GithubSession),
        |state: &GithubSession| {
            start_project_pull(state);
        },
    ] {
        let server = queued_http_server(repository_issue_answers(&repository_fixture()));
        let state = connected_session();
        repository_fetch_impl(&client(), &server.base, &state, 101, "R_REPOSITORY", &|p| {
            if p.phase == "details" && p.loaded == 13 {
                interrupt(&state);
            }
        })
        .await
        .expect_err("the interrupted read fails");
    }

    let server = queued_http_server(vec![json_response(403, &json!({}))]);
    usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect_err("the refused read fails");

    let lines: Vec<String> = github_read_lines(&capture)
        .iter()
        .map(|line| shape(line))
        .collect();
    assert_eq!(
        lines,
        [
            "github read: op=usage_pull_requests outcome=ok elapsed_ms=_ requests=5 ci_requests=0 ci_ms=0 limit_waits=0 limit_wait_ms=0",
            "github read: op=repository_fetch outcome=cancelled elapsed_ms=_ requests=5 ci_requests=0 ci_ms=0 limit_waits=0 limit_wait_ms=0",
            "github read: op=repository_fetch outcome=superseded elapsed_ms=_ requests=5 ci_requests=0 ci_ms=0 limit_waits=0 limit_wait_ms=0",
            "github read: op=usage_pull_requests outcome=failed elapsed_ms=_ requests=1 ci_requests=0 ci_ms=0 limit_waits=0 limit_wait_ms=0",
        ]
    );
}

#[tokio::test]
async fn github_read_lines_carry_no_token_login_or_repository_name() {
    let capture = ThreadLogCapture::start();
    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect("the pull requests load");
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    repository_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .expect("the repository loads");
    let lines = github_read_lines(&capture);
    assert!(
        !lines.is_empty(),
        "a read line exists to inspect: {lines:?}"
    );
    for line in &lines {
        for secret in [TOKEN, LOGIN, "octocat/usage-demo"] {
            assert!(!line.contains(secret), "read line carries {secret}: {line}");
        }
    }
}

#[test]
fn github_now_is_a_github_instant() {
    assert!(github_instant(&json!(github_now())).is_some());
}

// ---- T13: CI permissions from the App installations ---------------------------------------

#[tokio::test]
async fn installations_are_read_by_page_from_the_constants_and_link_only_says_there_is_more() {
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |_, _| {});
    // GitHub names the next page by URL. This one points at another host and path, so only
    // its presence may count: the second request is still built from the constants.
    answers[10] = json_response_with_header(
        200,
        "Link: <https://evil.example/elsewhere?per_page=100&page=7>; rel=\"next\", \
             <https://evil.example/elsewhere?per_page=100&page=9>; rel=\"last\"",
        &installations_body(&[("zeta-labs", json!({ "actions": "read" }))]),
    );
    answers.insert(
        INSTALLATIONS_ANSWER + 1,
        json_response(
            200,
            &installations_body(&[("alpha-labs", json!({ "checks": "write" }))]),
        ),
    );
    let server = queued_http_server(answers);
    let state = connected_session();
    let read = fetch_project(&server.base, &state)
        .await
        .0
        .expect("the Project loads");
    assert_eq!(
        serde_json::to_value(&read).unwrap()["ciPermissions"],
        json!({
            "checksMissing": ["zeta-labs"],
            "actionsMissing": ["alpha-labs"],
            "statusesMissing": ["alpha-labs", "zeta-labs"]
        }),
        "both pages are read"
    );
    let raw = server.raw_requests();
    assert_eq!(
        installation_requests(&raw),
        2,
        "two installations pages and no third"
    );
    assert_eq!(
        request_line(&raw[10]),
        "GET /user/installations?per_page=100&page=1 HTTP/1.1"
    );
    assert_eq!(
        request_line(&raw[11]),
        "GET /user/installations?per_page=100&page=2 HTTP/1.1",
        "the next page is the constant path with the next page number"
    );
    for r in &raw[10..] {
        assert!(
            !r.contains("evil.example") && !r.contains("elsewhere"),
            "nothing from the Link header reaches a request: {r}"
        );
    }
}

#[tokio::test]
async fn installation_permissions_name_the_accounts_lacking_each_grant_and_a_bad_answer_fails_loudly(
) {
    let read = read_with(|key, body| {
        if key == "installations" {
            *body = installations_body(&[
                (
                    "zeta-labs",
                    json!({ "actions": "read", "statuses": "read", "pull_requests": "read" }),
                ),
                (
                    "mid-labs",
                    json!({ "checks": "read", "pull_requests": "read" }),
                ),
                (
                    "both-labs",
                    json!({ "checks": "write", "actions": "read", "statuses": "write" }),
                ),
                (
                    "alpha-labs",
                    json!({ "checks": "none", "actions": "write", "statuses": "none" }),
                ),
            ]);
        }
    })
    .await
    .expect("the Project loads");
    assert_eq!(
        serde_json::to_value(&read).unwrap()["ciPermissions"],
        json!({
            "checksMissing": ["alpha-labs", "zeta-labs"],
            "actionsMissing": ["mid-labs"],
            "statusesMissing": ["alpha-labs", "mid-labs"]
        }),
        "an absent grant or one that is neither read nor write is missing, and the accounts \
             are sorted"
    );

    let installation = |account: Value, permissions: Value| json!({ "installations": [{ "account": account, "permissions": permissions }] });
    let cases = [
        (
            "a page without its installations",
            json!({ "total_count": 1 }),
        ),
        ("an answer that is not an object", Value::Null),
        (
            "an account without a login",
            installation(json!(null), every_grant()),
        ),
        (
            "a login outside GitHub's shape",
            installation(json!({ "login": "<script>" }), every_grant()),
        ),
        (
            "a login longer than GitHub allows",
            installation(
                json!({ "login": "a".repeat(MAX_LOGIN_LEN + 1) }),
                every_grant(),
            ),
        ),
        (
            "a grant that is not a string",
            installation(json!({ "login": "zeta-labs" }), json!({ "checks": 1 })),
        ),
    ];
    for (what, answer) in cases {
        let read = read_with(|key, body| {
            if key == "installations" {
                *body = answer.clone();
            }
        })
        .await
        .unwrap_or_else(|e| panic!("{what}: the Project still loads, not {e}"));
        assert_eq!(
            serde_json::to_value(&read).unwrap()["ciPermissions"],
            json!({ "unreadable": "bad-json" }),
            "{what}"
        );
    }
}

fn installation_requests(raw: &[String]) -> usize {
    raw.iter()
        .filter(|r| request_line(r).starts_with("GET /user/installations?"))
        .count()
}

// What one installations answer made of the load: its CI permissions, or the load's refusal,
// and how many installations pages it asked for.
async fn installations_outcome(answers: Vec<String>) -> (Value, usize, bool) {
    let server = queued_http_server(answers);
    let state = connected_session();
    let (read, _) = fetch_project(&server.base, &state).await;
    let outcome = match read {
        Ok(read) => serde_json::to_value(&read).unwrap()["ciPermissions"].clone(),
        Err(failure) => json!({ "loadRefused": failure.to_string() }),
    };
    let dropped = lock_field(&state.cell).current.is_none();
    (
        outcome,
        installation_requests(&server.raw_requests()),
        dropped,
    )
}

#[tokio::test]
async fn a_rest_refusal_maps_to_its_kind() {
    let fixture = project_fixture();
    let message = json!({ "message": "refused" });
    let cases = [
        (
            json_response_with_header(
                403,
                "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758000000",
                &message,
            ),
            "rate-limited reset=1758000000",
        ),
        (
            json_response_with_header(429, "retry-after: 60", &message),
            "rate-limited retry=60",
        ),
        (json_response(401, &message), "auth-revoked"),
        (json_response(403, &message), "forbidden"),
        (json_response(404, &message), "http-404"),
        (json_response(422, &message), "http-422"),
        (json_response(500, &message), "http-500"),
    ];
    for (refusal, kind) in cases {
        let mut answers = project_answers(&fixture, |_, _| {});
        answers[10] = refusal;
        let (outcome, requests, dropped) = installations_outcome(answers).await;
        let revoked = kind == "auth-revoked";
        let expected = if revoked {
            json!({ "loadRefused": kind })
        } else {
            json!({ "unreadable": kind })
        };
        assert_eq!(
            outcome, expected,
            "a refusal is named by its kind, never read as every grant held"
        );
        assert_eq!(requests, 1, "{kind}: no retry");
        assert_eq!(
            dropped, revoked,
            "{kind}: only a revoked credential is dropped"
        );
    }
}

// A permission list the app could not read makes CI evidence unavailable, and nothing
// else. Only a dead credential still refuses the whole load.
#[tokio::test]
async fn an_unreadable_installations_answer_leaves_the_project_read_whole_and_marks_ci_permissions_unreadable(
) {
    let fixture = project_fixture();
    let message = json!({ "message": "refused" });
    let cases = [
        (Some(json_response(403, &message)), "forbidden"),
        (Some(json_response(500, &message)), "http-500"),
        (Some(json_response(200, &Value::Null)), "bad-json"),
        (
            Some(json_response_with_header(
                403,
                "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758000000",
                &message,
            )),
            "rate-limited reset=1758000000",
        ),
        // The server closes after the tenth answer, so the installations request never lands.
        (None, "network-error"),
    ];
    for (answer, kind) in cases {
        let mut answers = project_answers(&fixture, |_, _| {});
        answers.truncate(10);
        answers.extend(answer);
        let server = queued_http_server(answers);
        let (read, _) = fetch_project(&server.base, &connected_session()).await;
        let read = read.unwrap_or_else(|e| panic!("{kind}: the Project still loads, not {e}"));
        let mut expected = expected_read(&fixture);
        expected["ciPermissions"] = json!({ "unreadable": kind });
        without_ci(&mut expected);
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            expected,
            "{kind}: the inventory is whole, the CI permissions are unreadable, and no pull \
                 request carries CI evidence"
        );
    }

    let mut answers = project_answers(&fixture, |_, _| {});
    answers[10] = json_response(401, &message);
    let (outcome, _, dropped) = installations_outcome(answers).await;
    assert_eq!(
        outcome,
        json!({ "loadRefused": "auth-revoked" }),
        "a dead credential still refuses the load"
    );
    assert!(dropped);
}

// Ten pages of installations is more than any sign-in plausibly reaches; a Link that still
// says there is more stops the read there, as unreadable, and asks for no eleventh page.
#[tokio::test]
async fn installations_stop_at_the_page_cap() {
    let fixture = project_fixture();
    let pages = |last_says_more: bool| {
        let mut answers = project_answers(&fixture, |_, _| {});
        answers.truncate(10);
        for page in 1..=10 {
            let login = format!("org-{page:02}");
            let body = installations_body(&[(login.as_str(), json!({ "actions": "read" }))]);
            answers.push(if page < 10 || last_says_more {
                json_response_with_header(
                    200,
                    "Link: <https://api.github.com/user/installations?page=99>; rel=\"next\"",
                    &body,
                )
            } else {
                json_response(200, &body)
            });
        }
        // An eleventh page is scripted, so asking for it would be read, not refused.
        answers.push(json_response(200, &installations_body(&[])));
        // Then the CI stage's answers, so none of its requests meets a closed connection.
        answers.extend(project_answers(&fixture, |_, _| {}).split_off(INSTALLATIONS_ANSWER + 1));
        answers
    };

    let (outcome, requests, _) = installations_outcome(pages(false)).await;
    let all: Vec<String> = (1..=10).map(|p| format!("org-{p:02}")).collect();
    assert_eq!(
        outcome,
        json!({ "checksMissing": all, "actionsMissing": [], "statusesMissing": all }),
        "ten pages are read whole"
    );
    assert_eq!(requests, 10);

    let (outcome, requests, _) = installations_outcome(pages(true)).await;
    assert_eq!(outcome, json!({ "unreadable": "capped" }));
    assert_eq!(requests, 10, "no eleventh installations page is asked for");
}

pub(super) fn probe_counts(counts: &std::collections::BTreeMap<String, usize>) -> String {
    if counts.is_empty() {
        return "none".to_string();
    }
    counts
        .iter()
        .map(|(key, n)| format!("{key}={n}"))
        .collect::<Vec<_>>()
        .join(",")
}

// Each GraphQL error type and how many errors carry it; the messages and paths GitHub sends
// with them can name a node id, so they are not printed.
pub(super) fn probe_error_type_counts(body: &Value) -> String {
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for error in body["errors"].as_array().into_iter().flatten() {
        *counts
            .entry(error["type"].as_str().unwrap_or("?").to_string())
            .or_default() += 1;
    }
    probe_counts(&counts)
}

// How many deployments carry each production flag and whether the environment is named
// production; the environment names, commit ids and creators are not printed.
pub(super) fn probe_production_counts(deployments: &[Value]) -> String {
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for deployment in deployments {
        let production = deployment["production_environment"]
            .as_bool()
            .map_or("absent".to_string(), |p| p.to_string());
        let named = deployment["environment"]
            .as_str()
            .is_some_and(|e| e.eq_ignore_ascii_case("production"));
        *counts
            .entry(format!(
                "production_flag={production},named_production={named}"
            ))
            .or_default() += 1;
    }
    probe_counts(&counts)
}

#[test]
fn deployment_probe_prints_no_names_ids_or_messages() {
    let deployments = [
        json!({ "environment": "secret-env-SENTINEL", "production_environment": false,
                "sha": "sha-SENTINEL", "node_id": "node-SENTINEL",
                "creator": { "login": "login-SENTINEL" } }),
        json!({ "environment": "Production", "production_environment": true,
                "sha": "sha-SENTINEL", "creator": { "login": "login-SENTINEL" } }),
        json!({ "environment": "secret-env-SENTINEL", "sha": "sha-SENTINEL" }),
        json!({ "environment": "secret-env-SENTINEL", "production_environment": false }),
    ];
    let counts = probe_production_counts(&deployments);
    assert_eq!(
        counts,
        "production_flag=absent,named_production=false=1,\
             production_flag=false,named_production=false=2,\
             production_flag=true,named_production=true=1"
    );
    let body = json!({ "errors": [
        { "type": "NOT_FOUND", "path": ["nodes", 0], "locations": [{ "line": 1 }],
          "message": "Could not resolve to a node with the global id of 'node-SENTINEL'" },
        { "type": "FORBIDDEN", "message": "message-SENTINEL" },
        { "type": "NOT_FOUND", "message": "message-SENTINEL" },
    ] });
    let errors = probe_error_type_counts(&body);
    assert_eq!(errors, "FORBIDDEN=1,NOT_FOUND=2");
    for printed in [&counts, &errors] {
        assert!(!printed.contains("SENTINEL"), "{printed}");
    }
}
