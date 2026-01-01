use super::*;
use crate::github::project::{
    calendar_instant, cancel_project_pull, project_ci_fetch_impl, project_fetch_impl,
    project_merged_fetch_impl,
};
use crate::github::requests::{API_BASE, API_VERSION, USER_AGENT};
use crate::github::sign_in::{device_begin_impl, device_wait_impl, disconnect_impl, WallClock};
use crate::github::test_support::{
    aggregate_answers, aggregate_refs, client, connected_session, engineering_flow_answers,
    engineering_flow_fixture, engineering_flow_refs, every_grant, expected_read, fetch_project,
    github_read_lines, installations_body, json_response_with_header, project_answers,
    project_fixture, queued_http_server, read_count, read_field, read_keys, read_with,
    repository_fixture, repository_inventory_answers, repository_issue_answers, request_line,
    unreadable_project_items, usage_pull_request_answers, usage_pull_request_fixture,
    with_aggregate_budget, without_ci, HeldServer, INSTALLATIONS_ANSWER, LOGIN, PROJECT_REF,
    READ_LINE_KEYS, TOKEN,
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

#[test]
fn probe_requires_current_project_status() {
    let project_id = "PVT_current";
    let project_created_at = "2025-01-02T00:00:00Z";
    let response = json!({
        "data": { "organization": { "projectV2": {
            "id": project_id,
            "number": 1,
            "items": { "nodes": [{ "content": {
                "timelineItems": { "nodes": [{
                    "__typename": "ProjectV2ItemStatusChangedEvent",
                    "createdAt": "2025-01-03T00:00:00Z",
                    "status": "Done",
                    "project": { "id": project_id, "number": 1 }
                }] }
            } }] }
        } } }
    });
    let count = |status, body: &Value| {
        probe_current_project_status_count(status, body, project_id, project_created_at)
    };
    assert!(matches!(count(200, &response), Some(count) if count > 0));

    for (case, field, value) in [
        (
            "a foreign Project with the same number",
            "project",
            json!({ "id": "PVT_retired", "number": 1 }),
        ),
        ("an invalid date", "createdAt", json!("invalid")),
        (
            "a date before Project creation",
            "createdAt",
            json!("2025-01-01T23:59:59Z"),
        ),
    ] {
        let mut body = response.clone();
        body["data"]["organization"]["projectV2"]["items"]["nodes"][0]["content"]
            ["timelineItems"]["nodes"][0][field] = value;
        assert_eq!(count(200, &body), Some(0), "{case}");
    }

    let mut wrong_root = response.clone();
    wrong_root["data"]["organization"]["projectV2"]["id"] = json!("PVT_other");
    assert_eq!(count(200, &wrong_root), None, "wrong Project root");
    assert_eq!(count(503, &response), None, "failed HTTP response");

    for errors in [
        json!([{ "type": "FORBIDDEN", "path": ["organization", "projectV2"] }]),
        json!({ "message": "malformed errors member" }),
    ] {
        let mut body = response.clone();
        body["errors"] = errors.clone();
        assert_eq!(count(200, &body), None, "errors member: {errors}");
    }
}

#[test]
fn probe_requires_explicit_contents_denial() {
    let denial = json!({ "type": "FORBIDDEN", "path": ["repository", "object"] });
    let response = json!({
        "data": { "repository": { "object": null } },
        "errors": [denial]
    });
    assert!(probe_contents_denied(200, &response));
    assert!(!probe_contents_denied(201, &response), "wrong HTTP status");

    for (case, repository) in [
        ("absent object", json!({})),
        ("readable object", json!({ "object": { "oid": "abc" } })),
    ] {
        let mut body = response.clone();
        body["data"]["repository"] = repository;
        assert!(!probe_contents_denied(200, &body), "{case}");
    }

    let mut no_errors = response.clone();
    no_errors.as_object_mut().unwrap().remove("errors");
    assert!(!probe_contents_denied(200, &no_errors), "no errors member");

    for (case, errors) in [
        (
            "wrong error type",
            json!([{ "type": "NOT_FOUND", "path": ["repository", "object"] }]),
        ),
        (
            "wrong error path",
            json!([{ "type": "FORBIDDEN", "path": ["repository"] }]),
        ),
        ("extra error", json!([denial, denial])),
    ] {
        let mut body = response.clone();
        body["errors"] = errors;
        assert!(!probe_contents_denied(200, &body), "{case}");
    }
}

fn probe_contents_denied(status: u16, body: &Value) -> bool {
    status == 200
        && body
            .pointer("/data/repository/object")
            .is_some_and(Value::is_null)
        && matches!(
            body["errors"].as_array().map(Vec::as_slice),
            Some([error]) if error["type"] == "FORBIDDEN"
                && error["path"] == json!(["repository", "object"])
        )
}

fn probe_graphql_succeeded(status: u16, body: &Value) -> bool {
    status == 200
        && body
            .get("errors")
            .is_none_or(|errors| errors.as_array().is_some_and(Vec::is_empty))
}

fn probe_current_project_status_count(
    status: u16,
    body: &Value,
    project_id: &str,
    project_created_at: &str,
) -> Option<usize> {
    let project = &body["data"]["organization"]["projectV2"];
    if !probe_graphql_succeeded(status, body) || project["id"].as_str() != Some(project_id) {
        return None;
    }

    let items = project["items"]["nodes"].as_array()?;
    Some(
        items
            .iter()
            .filter_map(|item| item["content"]["timelineItems"]["nodes"].as_array())
            .flatten()
            .filter(|event| {
                event["__typename"] == "ProjectV2ItemStatusChangedEvent"
                    && event["status"].is_string()
                    && event["project"]["id"].as_str() == Some(project_id)
                    && calendar_instant(&event["createdAt"])
                        .is_some_and(|at| at >= project_created_at)
            })
            .count(),
    )
}

// ---- The live acceptance probe (owner-run, needs the registered app) --------------------
//
// Runs the real device flow against github.com, then exercises the exact reads the connector
// will make, so the minimum permission set is proven rather than inferred. Prints GITHUB-PROBE
// lines that classify each field. It also reads the app's
// installations and, on the repository's last ten merged pull requests, force-push nodes and
// cross-references in one scalar GraphQL batch with its errors and cost, then over REST the
// commit list order, check runs `latest` versus `all` and the count of commit statuses on
// each final head, and the Actions runs of a force-pushed pull request whose branch was
// deleted. Every installation must grant Commit statuses: read and Deployments: read, and no
// Contents. The deployment evidence (the deployments list, production deployment statuses,
// closed pull requests, their trace to production deployments and the traced pull request's
// commit dates) is read from GITHUB_PROBE_DEPLOY_REPO, which defaults to GITHUB_PROBE_REPO.
// Test-only: the GraphQL endpoint and queries live here and nowhere in production code.
//
//   FLOWGAUGE_LIVE_GITHUB=1 GITHUB_PROBE_ORG=<org> GITHUB_PROBE_PROJECT_NUMBER=3 \
//   GITHUB_PROBE_REPO=<owner>/<repo> \
//   cargo test --locked live_github_permission_probe -- --ignored --nocapture
#[tokio::test]
#[ignore = "reads live GitHub and needs a person to sign in; run it as the comment above says"]
async fn live_github_permission_probe() {
    assert_eq!(
        std::env::var("FLOWGAUGE_LIVE_GITHUB").as_deref(),
        Ok("1"),
        "the live probe needs FLOWGAUGE_LIVE_GITHUB=1"
    );
    let org = std::env::var("GITHUB_PROBE_ORG").expect("GITHUB_PROBE_ORG");
    let number: u64 = std::env::var("GITHUB_PROBE_PROJECT_NUMBER")
        .expect("GITHUB_PROBE_PROJECT_NUMBER")
        .parse()
        .expect("a project number");
    let repo = std::env::var("GITHUB_PROBE_REPO").expect("GITHUB_PROBE_REPO");
    let (owner, name) = repo.split_once('/').expect("owner/name");
    let deploy_repo = std::env::var("GITHUB_PROBE_DEPLOY_REPO").unwrap_or_else(|_| repo.clone());
    let (deploy_owner, deploy_name) = deploy_repo.split_once('/').expect("owner/name");

    let client = client();
    let state = GithubSession::default();
    let begin = device_begin_impl(&client, LOGIN_BASE, &state, |url| {
        eprintln!("GITHUB-PROBE open {url} and enter the code below");
        true
    })
    .await
    .expect("device code");
    eprintln!("GITHUB-PROBE user code: {}", begin.user_code);
    let connected = device_wait_impl(&client, LOGIN_BASE, API_BASE, &state, &WallClock)
        .await
        .expect("grant");
    eprintln!(
        "GITHUB-PROBE connected login={} token_type=user-access-token(ghu_) saved={:?}",
        connected.login, connected.saved
    );
    let token = lock_field(&state.cell)
        .current
        .as_ref()
        .unwrap()
        .token
        .clone();
    eprintln!(
        "GITHUB-PROBE token prefix: {}",
        &token[..4.min(token.len())]
    );

    // Keep the Contents refusal independent of the reads that must succeed under the same grant.
    let (contents_status, contents_body) = probe_graphql(
        &client,
        &token,
        "query ProbeContents($owner:String!,$name:String!){\
          repository(owner:$owner,name:$name){ object(expression:\"HEAD\"){ oid } } }",
        json!({ "owner": owner, "name": name }),
    )
    .await;
    let contents_errors = probe_errors(&contents_body);
    assert!(
        probe_contents_denied(contents_status, &contents_body),
        "Contents HEAD must return HTTP 200, an explicit null and only FORBIDDEN at repository.object: http={contents_status} errors={contents_errors}"
    );
    eprintln!("GITHUB-PROBE Contents HEAD returned explicit null: http={contents_status} errors={contents_errors}");

    let (preflight_status, preflight_body) = probe_graphql(
        &client,
        &token,
        "query ProbeProject($org:String!,$number:Int!){\
          organization(login:$org){ projectV2(number:$number){ id createdAt } } }",
        json!({ "org": org, "number": number }),
    )
    .await;
    assert!(
        probe_graphql_succeeded(preflight_status, &preflight_body),
        "Project preflight must return HTTP 200 without errors: http={preflight_status} errors={}",
        probe_errors(&preflight_body)
    );
    let preflight = &preflight_body["data"]["organization"]["projectV2"];
    let project_id = str_field(preflight, "id")
        .filter(|id| !id.is_empty())
        .expect("Project preflight must return a Project ID");
    let project_created_at = calendar_instant(&preflight["createdAt"])
        .expect("Project preflight must return a valid creation date");

    // Copied items can carry events from an older Project the App cannot read. Filter those
    // timelines at the selected Project's creation before asking GitHub to resolve the links.
    let query = "query Probe($org:String!,$number:Int!,$owner:String!,$name:String!,$since:DateTime!){\
          organization(login:$org){ projectV2(number:$number){ id title \
            fields(first:20){ totalCount nodes{ ... on ProjectV2FieldCommon { name dataType } } } \
            items(first:20){ totalCount nodes{ id type \
              fieldValues(first:10){ nodes{ \
                ... on ProjectV2ItemFieldSingleSelectValue { name } \
                ... on ProjectV2ItemFieldDateValue { date } } } \
              content{ ... on Issue { number state createdAt closedAt subIssuesSummary{ total } timelineItems(first:10,since:$since,itemTypes:[ADDED_TO_PROJECT_V2_EVENT,PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ nodes{ __typename \
                           ... on AddedToProjectV2Event { createdAt project { id } } \
                           ... on ProjectV2ItemStatusChangedEvent { createdAt previousStatus status wasAutomated project { id } } } } } \
                       ... on PullRequest { number state createdAt mergedAt timelineItems(first:10,since:$since,itemTypes:[ADDED_TO_PROJECT_V2_EVENT,PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ nodes{ __typename \
                           ... on AddedToProjectV2Event { createdAt project { id } } \
                           ... on ProjectV2ItemStatusChangedEvent { createdAt previousStatus status wasAutomated project { id } } } } } } } } } } \
          repository(owner:$owner,name:$name){ id isPrivate \
            issues(first:5,states:CLOSED,orderBy:{field:UPDATED_AT,direction:DESC}){ totalCount nodes{ number createdAt closedAt \
              timelineItems(first:20,itemTypes:[CLOSED_EVENT,REOPENED_EVENT,ADDED_TO_PROJECT_V2_EVENT,PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ \
                totalCount nodes{ __typename \
                  ... on ClosedEvent { createdAt } ... on ReopenedEvent { createdAt } \
                  ... on AddedToProjectV2Event { createdAt } \
                  ... on ProjectV2ItemStatusChangedEvent { createdAt previousStatus status wasAutomated } } } } } \
            pullRequests(first:1,states:MERGED){ totalCount nodes{ number createdAt mergedAt body \
              timelineItems(first:20,itemTypes:[MERGED_EVENT,CLOSED_EVENT,ADDED_TO_PROJECT_V2_EVENT,PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ \
                totalCount nodes{ __typename \
                  ... on MergedEvent { createdAt } ... on ClosedEvent { createdAt } \
                  ... on AddedToProjectV2Event { createdAt } \
                  ... on ProjectV2ItemStatusChangedEvent { createdAt previousStatus status wasAutomated } } } } } \
            } }";
    let (status, body) = probe_graphql(
        &client,
        &token,
        query,
        json!({ "org": org, "number": number, "owner": owner, "name": name, "since": project_created_at }),
    )
    .await;
    eprintln!("GITHUB-PROBE graphql http={status}");
    let data = &body["data"];
    let errors_text = probe_errors(&body);
    eprintln!("GITHUB-PROBE errors: {errors_text}");
    let report = |label: &str, present: bool, permission: &str| {
        eprintln!(
            "GITHUB-PROBE {label}: {} ({permission})",
            if present { "readable" } else { "NOT readable" }
        );
    };
    let project = &data["organization"]["projectV2"];
    report(
        "org project",
        !project.is_null(),
        "organization Projects: read",
    );
    let items = project["items"]["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let unreadable = unreadable_project_items(&items);
    // The sub-issue total marks a parent item, read under the same Issues permission.
    let issue_items = items
        .iter()
        .filter(|i| i["type"] == json!("ISSUE"))
        .collect::<Vec<_>>();
    let sub_issue_totals_readable = !issue_items.is_empty()
        && issue_items
            .iter()
            .all(|i| i["content"]["subIssuesSummary"]["total"].is_u64());
    let status_events_on_this_project =
        probe_current_project_status_count(status, &body, project_id, project_created_at);
    if !project.is_null() {
        eprintln!(
            "GITHUB-PROBE   project fields={} items={} read={} first item field values={} content_type={}",
            project["fields"]["totalCount"],
            project["items"]["totalCount"],
            items.len(),
            items.first().and_then(|i| i["fieldValues"]["nodes"].as_array()).map_or(0, Vec::len),
            items.first().and_then(|i| i["content"]["__typename"].as_str()).unwrap_or("unreadable")
        );
        if let Some(count) = status_events_on_this_project {
            eprintln!(
                "GITHUB-PROBE   Project Status transitions on Project {number} across those items: {count}"
            );
        }
        eprintln!(
            "GITHUB-PROBE   items whose issue or pull request the app cannot read: {}",
            if unreadable.is_empty() {
                "none".to_string()
            } else {
                unreadable.join(", ")
            }
        );
    }
    report(
        "Project issue items' subIssuesSummary.total",
        sub_issue_totals_readable,
        "Issues: read",
    );
    let repository = &data["repository"];
    report(
        "repository metadata",
        !repository.is_null(),
        "Metadata: read",
    );
    let issues = repository["issues"]["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    report("issues", !repository["issues"].is_null(), "Issues: read");
    eprintln!("GITHUB-PROBE   closed issues sampled={}", issues.len());
    let pull = &repository["pullRequests"]["nodes"][0];
    report(
        "pull requests",
        !repository["pullRequests"].is_null(),
        "Pull requests: read",
    );
    report(
        "merged pull request body",
        pull["body"].is_string(),
        "Pull requests: read",
    );
    probe_pull_request_evidence(&client, &token, owner, name).await;
    probe_deployment_evidence(&client, &token, deploy_owner, deploy_name).await;
    disconnect_impl(&state, None);

    let dated_events = |timeline: &Value| {
        timeline["nodes"].as_array().is_some_and(|nodes| {
            nodes.iter().all(|n| n["createdAt"].is_string()) && !nodes.is_empty()
        })
    };
    assert!(
        token.starts_with("ghu_"),
        "a device-flow GitHub App grant is a user access token"
    );
    let status_events_on_this_project = status_events_on_this_project.unwrap_or_else(|| {
        panic!(
            "Project and repository reads must return HTTP 200 without errors and the selected Project's items: http={status} errors={errors_text}"
        )
    });
    assert!(
        project["fields"]["totalCount"].as_u64().unwrap_or(0) > 0,
        "Project fields readable"
    );
    assert!(
        !items.is_empty() && items.iter().all(|i| i["fieldValues"]["nodes"].is_array()),
        "Project items and their field values readable"
    );
    assert!(
        unreadable.is_empty(),
        "every Project item's issue or pull request readable, none redacted: {unreadable:?}"
    );
    assert!(
        sub_issue_totals_readable,
        "every Project issue item's sub-issue total readable as a whole number"
    );
    // A repository timeline can be readable even when it supplies no evidence for this Project.
    assert!(
        status_events_on_this_project > 0,
        "at least one dated Project Status transition for Project {number} since its creation among its first twenty items"
    );
    assert!(!repository.is_null(), "repository metadata readable");
    assert_eq!(
        repository["isPrivate"],
        json!(true),
        "the private repository"
    );
    assert!(
        !issues.is_empty()
            && issues
                .iter()
                .all(|i| i["closedAt"].is_string() && dated_events(&i["timelineItems"])),
        "closed issues' dates and their dated closed/reopened and Project history readable"
    );
    assert!(
        pull["mergedAt"].is_string()
            && pull["body"].is_string()
            && dated_events(&pull["timelineItems"]),
        "a merged pull request's body, dates and dated merge and Project Status history readable"
    );
}

fn probe_request(req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
    req.header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-GitHub-Api-Version", API_VERSION)
        .bearer_auth(token)
}

async fn probe_get_json(
    client: &reqwest::Client,
    token: &str,
    url: &str,
    query: &[(&str, &str)],
) -> (u16, Value) {
    let resp = probe_request(client.get(url), token)
        .query(query)
        .send()
        .await
        .expect("probe get request");
    let status = resp.status().as_u16();
    (status, resp.json().await.expect("probe get json"))
}

async fn probe_graphql(
    client: &reqwest::Client,
    token: &str,
    query: &str,
    variables: Value,
) -> (u16, Value) {
    let resp = probe_request(client.post(format!("{API_BASE}/graphql")), token)
        .json(&json!({ "query": query, "variables": variables }))
        .send()
        .await
        .expect("graphql request");
    let status = resp.status().as_u16();
    (status, resp.json().await.expect("graphql json"))
}

// Each error as type:path:message, consecutive errors that differ only in their path's last
// numeric index collapsed into one entry with an xN count.
fn probe_errors(body: &Value) -> String {
    let Some(errors) = body["errors"].as_array().filter(|e| !e.is_empty()) else {
        return "none".to_string();
    };
    let repeats = |a: &Value, b: &Value| {
        a["type"] == b["type"]
            && a["message"] == b["message"]
            && match (a["path"].as_array(), b["path"].as_array()) {
                (Some(pa), Some(pb)) => match (pa.split_last(), pb.split_last()) {
                    (Some((la, ra)), Some((lb, rb))) => ra == rb && la.is_u64() && lb.is_u64(),
                    _ => false,
                },
                _ => false,
            }
    };
    let mut groups: Vec<(&Value, usize)> = Vec::new();
    for error in errors {
        match groups.last_mut() {
            Some((first, count)) if repeats(first, error) => *count += 1,
            _ => groups.push((error, 1)),
        }
    }
    groups
        .iter()
        .map(|(e, count)| {
            let path = if e["path"].is_null() {
                "-".to_string()
            } else {
                e["path"].to_string()
            };
            let message = e["message"]
                .as_str()
                .unwrap_or("?")
                .chars()
                .take(160)
                .collect::<String>();
            let entry = format!("{}:{path}:{message}", e["type"].as_str().unwrap_or("?"));
            if *count > 1 {
                format!("{entry} x{count}")
            } else {
                entry
            }
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

// The CI evidence, read over REST because a GraphQL Commit needs Contents: which accounts
// the app is installed on with which checks, actions, pull request and commit status
// permissions, none granting Contents; whether a force-push node reads without Commit fields;
// what the scalar pull request batch costs; the order of a pull request's REST commit list;
// check runs `latest` versus `all` and the count of commit statuses on each final head; and
// the Actions runs of a force-pushed pull request whose branch was deleted. Prints only
// counts; never a branch name, title, body, commit message or sha.
async fn probe_pull_request_evidence(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    name: &str,
) {
    let resp = probe_request(
        client.get(format!("{API_BASE}/user/installations?per_page=100&page=1")),
        token,
    )
    .send()
    .await
    .expect("installations request");
    let status = resp.status().as_u16();
    let has_next = resp
        .headers()
        .get(reqwest::header::LINK)
        .and_then(|l| l.to_str().ok())
        .is_some_and(|l| l.contains("rel=\"next\""));
    let body: Value = resp.json().await.expect("installations json");
    eprintln!(
        "GITHUB-PROBE installations http={status} total_count={} has_next={has_next}",
        body["total_count"]
    );
    for installation in body["installations"].as_array().into_iter().flatten() {
        let permission = |key: &str| {
            installation["permissions"][key]
                .as_str()
                .unwrap_or("none")
                .to_string()
        };
        eprintln!(
            "GITHUB-PROBE installation account={} checks={} actions={} pull_requests={} \
                 statuses={} deployments={}",
            installation["account"]["login"].as_str().unwrap_or("?"),
            permission("checks"),
            permission("actions"),
            permission("pull_requests"),
            permission("statuses"),
            permission("deployments")
        );
        assert!(
            installation["permissions"].get("contents").is_none(),
            "no installation grants Contents"
        );
        assert_eq!(
            permission("statuses"),
            "read",
            "every installation grants Commit statuses: read"
        );
        assert_eq!(
            installation["permissions"]["deployments"].as_str(),
            Some("read"),
            "every installation grants Deployments: read"
        );
    }

    let (status, body) = probe_graphql(
        client,
        token,
        "query Merged($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ \
               pullRequests(states:MERGED, last:10){ nodes{ id number createdAt mergedAt headRefName \
                 forcePushes: timelineItems(first:1, itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){ nodes{ __typename } } } } } }",
        json!({ "owner": owner, "name": name }),
    )
    .await;
    let merged = body["data"]["repository"]["pullRequests"]["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    eprintln!(
        "GITHUB-PROBE merged http={status} errors={} prs={}",
        probe_errors(&body),
        merged.len()
    );
    // An error whose path runs through this pull request's forcePushes connection.
    let refused = |index: usize| {
        let prefix = [
            json!("repository"),
            json!("pullRequests"),
            json!("nodes"),
            json!(index),
            json!("forcePushes"),
        ];
        body["errors"].as_array().into_iter().flatten().any(|e| {
            e["path"]
                .as_array()
                .is_some_and(|path| path.starts_with(&prefix))
        })
    };
    for (index, pull) in merged.iter().enumerate() {
        eprintln!(
            "GITHUB-PROBE pr={} force_push_node={}",
            pull["number"],
            if refused(index) {
                "refused"
            } else {
                probe_force_push_node(pull)
            }
        );
    }

    let ids = merged.iter().map(|p| p["id"].clone()).collect::<Vec<_>>();
    let (status, body) = probe_graphql(
        client,
        token,
        "query($ids:[ID!]!){ rateLimit{ cost nodeCount remaining } nodes(ids:$ids){ ... on PullRequest{ \
               id number repository{ nameWithOwner } mergedAt createdAt headRefName headRefOid \
               draftEvents: timelineItems(first:20, itemTypes:[READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]){ pageInfo{ hasNextPage } nodes{ \
                 __typename ... on ReadyForReviewEvent{ createdAt } ... on ConvertToDraftEvent{ createdAt } } } \
               crossRefs: timelineItems(first:50, itemTypes:[CROSS_REFERENCED_EVENT]){ pageInfo{ hasNextPage } nodes{ \
                 ... on CrossReferencedEvent{ source{ ... on PullRequest{ id number repository{ nameWithOwner } mergedAt title body } } } } } \
               forcePushes: timelineItems(first:1, itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){ nodes{ __typename } } } } }",
        json!({ "ids": ids }),
    )
    .await;
    let rate = &body["data"]["rateLimit"];
    eprintln!(
        "GITHUB-PROBE batch http={status} errors={} cost={} nodeCount={} remaining={}",
        probe_errors(&body),
        rate["cost"],
        rate["nodeCount"],
        rate["remaining"]
    );
    for pull in body["data"]["nodes"].as_array().into_iter().flatten() {
        eprintln!(
            "GITHUB-PROBE pr={} cross_ref_nodes={} cross_ref_has_next={} force_push_node={} head_ref_oid={} draft_events={} draft_events_has_next={}",
            pull["number"],
            pull["crossRefs"]["nodes"].as_array().map_or(0, Vec::len),
            pull["crossRefs"]["pageInfo"]["hasNextPage"],
            probe_force_push_node(pull),
            if pull["headRefOid"].is_string() {
                "present"
            } else {
                "absent"
            },
            probe_draft_events(pull),
            pull["draftEvents"]["pageInfo"]["hasNextPage"]
        );
    }
    for pull in body["data"]["nodes"].as_array().into_iter().flatten() {
        probe_ready_event_run_timing(client, token, pull).await;
    }

    // The force-pushed, branch-deleted pull request: GITHUB_PROBE_FORCED_PULL when set,
    // otherwise the first force-pushed one among the last ten merged.
    let env_number = |var: &str| {
        std::env::var(var)
            .ok()
            .map(|raw| probe_number_setting(var, &raw))
    };
    let forced_pull = env_number("GITHUB_PROBE_FORCED_PULL");
    let forced = match forced_pull {
        Some(number) => merged.iter().find(|p| p["number"] == json!(number)),
        None => merged
            .iter()
            .find(|p| probe_force_push_node(p) == "present"),
    };
    let Some(forced) = forced else {
        eprintln!(
            "GITHUB-PROBE forced pr: none ({}); commit order and actions runs skipped",
            forced_pull.map_or_else(
                || "none force-pushed among the last 10 merged".to_string(),
                |number| format!(
                    "pull request {number} not among the last 10 merged, or none force-pushed"
                )
            )
        );
        probe_rerun_heads(client, token, owner, name, &merged).await;
        return;
    };
    eprintln!("GITHUB-PROBE forced pr={}", forced["number"]);
    let (status, commits, remaining) =
        probe_pull_commits(client, token, owner, name, &forced["number"]).await;
    let dates = commits.as_array().map(|c| {
        c.iter()
            .map(|c| c["commit"]["committer"]["date"].as_str())
            .collect::<Option<Vec<_>>>()
    });
    let oldest_first = match dates {
        Some(Some(dates)) => dates.windows(2).all(|w| w[0] <= w[1]).to_string(),
        _ => "unknown".to_string(),
    };
    eprintln!(
        "GITHUB-PROBE rest pull commits http={status} count={} oldest_first={oldest_first} ratelimit_remaining={remaining}",
        commits
            .as_array()
            .map_or("-".to_string(), |c| c.len().to_string())
    );

    probe_rerun_heads(client, token, owner, name, &merged).await;

    let head_ref = forced["headRefName"].as_str().unwrap_or("");
    let created = format!(
        "{}..{}",
        forced["createdAt"].as_str().unwrap_or(""),
        forced["mergedAt"].as_str().unwrap_or("")
    );
    let resp = probe_request(
        client.get(format!("{API_BASE}/repos/{owner}/{name}/actions/runs")),
        token,
    )
    .query(&[
        ("branch", head_ref),
        ("created", created.as_str()),
        ("per_page", "100"),
    ])
    .send()
    .await
    .expect("actions runs request");
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.expect("actions runs json");
    let runs = body["workflow_runs"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let listed = commits
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["sha"].as_str())
        .collect::<Vec<_>>();
    let mut head_shas = runs
        .iter()
        .filter_map(|r| r["head_sha"].as_str())
        .collect::<Vec<_>>();
    head_shas.sort_unstable();
    head_shas.dedup();
    let replaced = head_shas
        .iter()
        .filter(|sha| !listed.contains(sha))
        .collect::<Vec<_>>();
    eprintln!(
        "GITHUB-PROBE rest actions runs http={status} total_count={} pages=1 distinct_head_shas={} head_shas_not_in_commit_list={} head_branch_all_match={} message={}",
        body["total_count"],
        head_shas.len(),
        replaced.len(),
        runs.iter().all(|r| r["head_branch"] == json!(head_ref)),
        body["message"].as_str().unwrap_or("none")
    );
    for sha in replaced.into_iter().take(3) {
        let (latest, conclusions) =
            probe_check_runs(client, token, owner, name, sha, "latest").await;
        eprintln!(
            "GITHUB-PROBE replaced head check_runs latest={latest} conclusions={conclusions}"
        );
    }

    // A re-run workflow run on the probed repository: attempt 1 was cancelled with a failed job.
    if let Some(run) = env_number("GITHUB_PROBE_RERUN_RUN") {
        let (status, body) = probe_get_json(
            client,
            token,
            &format!("{API_BASE}/repos/{owner}/{name}/actions/runs/{run}/jobs"),
            &[("filter", "all"), ("per_page", "100")],
        )
        .await;
        let mut by_attempt = std::collections::BTreeMap::<(u64, String), usize>::new();
        for job in body["jobs"].as_array().into_iter().flatten() {
            let attempt = job["run_attempt"].as_u64().unwrap_or(0);
            let conclusion = job["conclusion"].as_str().unwrap_or("null").to_string();
            *by_attempt.entry((attempt, conclusion)).or_default() += 1;
        }
        let by_attempt = by_attempt
            .iter()
            .map(|((attempt, conclusion), n)| format!("{attempt}:{conclusion}:{n}"))
            .collect::<Vec<_>>()
            .join(",");
        eprintln!(
            "GITHUB-PROBE run jobs http={status} total_count={} by_attempt={by_attempt} message={}",
            body["total_count"],
            body["message"].as_str().unwrap_or("none")
        );
    } else {
        eprintln!("GITHUB-PROBE run jobs: skipped (GITHUB_PROBE_RERUN_RUN unset)");
    }

    // The open-window case: a pull request whose branch has runs that predate the pull request.
    let window_env = |var: &str| std::env::var(var).map_err(|_| var.to_string());
    let window_case = (|| {
        Ok::<_, String>((
            window_env("GITHUB_PROBE_WINDOW_REPO")?,
            window_env("GITHUB_PROBE_WINDOW_BRANCH")?,
            // The pull request opened here, after a failed push-triggered run on the branch.
            probe_instant_setting(
                "GITHUB_PROBE_WINDOW_OPENED",
                window_env("GITHUB_PROBE_WINDOW_OPENED")?,
            ),
            // And merged here, the upper bound of the open-lower-bound `created` window.
            probe_instant_setting(
                "GITHUB_PROBE_WINDOW_MERGED",
                window_env("GITHUB_PROBE_WINDOW_MERGED")?,
            ),
        ))
    })();
    let (window_repo, window_branch, window_opened, window_merged) = match window_case {
        Ok(values) => values,
        Err(var) => {
            eprintln!("GITHUB-PROBE open window runs: skipped ({var} unset)");
            return;
        }
    };
    let window = format!("*..{window_merged}");
    let (status, body) = probe_get_json(
        client,
        token,
        &format!("{API_BASE}/repos/{window_repo}/actions/runs"),
        &[
            ("branch", window_branch.as_str()),
            ("created", window.as_str()),
            ("per_page", "100"),
        ],
    )
    .await;
    let before_open = body["workflow_runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| {
            r["created_at"]
                .as_str()
                .is_some_and(|c| c < window_opened.as_str())
        })
        .collect::<Vec<_>>();
    eprintln!(
        "GITHUB-PROBE open window runs http={status} total_count={} before_pr_open={} before_pr_open_failed={} message={}",
        body["total_count"],
        before_open.len(),
        before_open
            .iter()
            .filter(|r| r["conclusion"] == json!("failure"))
            .count(),
        body["message"].as_str().unwrap_or("none")
    );
}

// The draft and ready events in timeline order as R (ready for review) and C (convert to draft).
fn probe_draft_events(pull: &Value) -> String {
    let letters = pull["draftEvents"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| match n["__typename"].as_str() {
            Some("ReadyForReviewEvent") => Some('R'),
            Some("ConvertToDraftEvent") => Some('C'),
            _ => None,
        })
        .collect::<String>();
    if letters.is_empty() {
        "none".to_string()
    } else {
        letters
    }
}

// Epoch seconds of GitHub's fixed `YYYY-MM-DDTHH:MM:SSZ` shape, None for any other shape.
// Howard Hinnant's days-from-civil, the inverse of `iso_utc_from_epoch_ms`.
fn probe_epoch_s(value: &Value) -> Option<i64> {
    let s = github_instant(value)?;
    let num = |range: std::ops::Range<usize>| s[range].parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + num(11..13)? * 3600 + num(14..16)? * 60 + num(17..19)?)
}

// Workflow runs on the pull request's branch created up to its merge, timed against each
// ready-for-review event: the first run at or after the event, and the runs just before it.
async fn probe_ready_event_run_timing(client: &reqwest::Client, token: &str, pull: &Value) {
    let number = &pull["number"];
    let repo = pull["repository"]["nameWithOwner"].as_str().unwrap_or("");
    let created = format!("*..{}", pull["mergedAt"].as_str().unwrap_or(""));
    let (status, body) = probe_get_json(
        client,
        token,
        &format!("{API_BASE}/repos/{repo}/actions/runs"),
        &[
            ("branch", pull["headRefName"].as_str().unwrap_or("")),
            ("created", &created),
            ("per_page", "100"),
        ],
    )
    .await;
    let listed = body["workflow_runs"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let pages_more = body["total_count"]
        .as_u64()
        .is_some_and(|total| total > listed.len() as u64);
    eprintln!(
        "GITHUB-PROBE pr={number} runs http={status} total_count={} pages_more={pages_more}",
        body["total_count"]
    );
    let mut heads = listed
        .iter()
        .filter_map(|r| r["head_sha"].as_str())
        .collect::<Vec<_>>();
    heads.sort_unstable();
    heads.dedup();
    let pr_created = probe_epoch_s(&pull["createdAt"]);
    let last_run_head = listed
        .iter()
        .filter_map(|r| Some((probe_epoch_s(&r["created_at"])?, r["head_sha"].as_str()?)))
        .max_by_key(|(created_at, _)| *created_at)
        .map(|(_, sha)| sha);
    let head_matches = match (last_run_head, pull["headRefOid"].as_str()) {
        (Some(run), Some(oid)) => (run == oid).to_string(),
        _ => "none".to_string(),
    };
    eprintln!(
        "GITHUB-PROBE pr={number} run_shape heads={} cancelled_runs={} rerun_runs={} early_runs={} head_ref_oid_is_last_run_head={head_matches}",
        heads.len(),
        listed
            .iter()
            .filter(|r| r["conclusion"] == json!("cancelled"))
            .count(),
        listed
            .iter()
            .filter(|r| r["run_attempt"].as_u64().is_some_and(|a| a > 1))
            .count(),
        listed
            .iter()
            .filter(|r| pr_created
                .zip(probe_epoch_s(&r["created_at"]))
                .is_some_and(|(pr, run)| run < pr))
            .count()
    );
    let runs = listed
        .iter()
        .filter_map(|r| probe_epoch_s(&r["created_at"]))
        .collect::<Vec<_>>();
    let ready_events = pull["draftEvents"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|n| n["__typename"] == json!("ReadyForReviewEvent"))
        .filter_map(|n| probe_epoch_s(&n["createdAt"]));
    for event in ready_events {
        let lag = runs
            .iter()
            .filter(|&&r| r >= event)
            .map(|r| r - event)
            .min()
            .filter(|&lag| lag <= 60)
            .map_or("none".to_string(), |lag| lag.to_string());
        let before = runs
            .iter()
            .filter(|&&r| r >= event - 5 && r < event)
            .count();
        eprintln!(
            "GITHUB-PROBE pr={number} ready_event lag_first_run_after_s={lag} runs_within_5s_before={before}"
        );
    }
}

fn probe_force_push_node(pull: &Value) -> &'static str {
    if pull["forcePushes"]["nodes"]
        .as_array()
        .is_some_and(|n| !n.is_empty())
    {
        "present"
    } else {
        "absent"
    }
}

// Check runs `latest` versus `all` on each pull request's final head, the last sha of its
// REST commit list, and how many commit statuses it carries; a pull request whose `all` total
// exceeds its `latest` one was re-run.
async fn probe_rerun_heads(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    name: &str,
    merged: &[Value],
) {
    let mut rerun_head = None;
    for pull in merged {
        let (_, commits, _) = probe_pull_commits(client, token, owner, name, &pull["number"]).await;
        let Some(sha) = commits
            .as_array()
            .and_then(|c| c.last())
            .and_then(|c| c["sha"].as_str())
        else {
            eprintln!(
                "GITHUB-PROBE pr={} check_runs skipped (no readable head)",
                pull["number"]
            );
            continue;
        };
        let (latest, latest_conclusions) =
            probe_check_runs(client, token, owner, name, sha, "latest").await;
        let (all, all_conclusions) = probe_check_runs(client, token, owner, name, sha, "all").await;
        eprintln!(
            "GITHUB-PROBE pr={} check_runs latest={latest} all={all} latest_conclusions={latest_conclusions} all_conclusions={all_conclusions}",
            pull["number"]
        );
        let statuses = probe_statuses(client, token, owner, name, sha).await;
        eprintln!("GITHUB-PROBE statuses sha=<omitted> count={statuses}");
        if rerun_head.is_none() && all.as_u64() > latest.as_u64() {
            rerun_head = Some(pull["number"].clone());
        }
    }
    eprintln!(
        "GITHUB-PROBE rerun head found: {}",
        rerun_head.map_or("none".to_string(), |n| n.to_string())
    );
}

// A pull request's REST commit list: status, body and the x-ratelimit-remaining header.
async fn probe_pull_commits(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    name: &str,
    number: &Value,
) -> (u16, Value, String) {
    let resp = probe_request(
        client.get(format!(
            "{API_BASE}/repos/{owner}/{name}/pulls/{number}/commits?per_page=100"
        )),
        token,
    )
    .send()
    .await
    .expect("pull commits request");
    let status = resp.status().as_u16();
    let remaining = resp
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("none")
        .to_string();
    let body = resp.json().await.expect("pull commits json");
    (status, body, remaining)
}

// Every item of a REST list across up to `max_pages` pages of 100: the first page's status, the
// pages read, the items, and whether GitHub still advertises a next page.
async fn probe_get_pages(
    client: &reqwest::Client,
    token: &str,
    url: &str,
    query: &[(&str, &str)],
    max_pages: usize,
) -> (u16, usize, Vec<Value>, bool) {
    let mut first_status = 0;
    let mut pages = 0;
    let mut items = Vec::new();
    let mut has_next = false;
    for page in 1..=max_pages {
        let resp = probe_request(client.get(url), token)
            .query(query)
            .query(&[("per_page", "100"), ("page", page.to_string().as_str())])
            .send()
            .await
            .expect("probe pages request");
        let status = resp.status().as_u16();
        has_next = resp
            .headers()
            .get(reqwest::header::LINK)
            .and_then(|l| l.to_str().ok())
            .is_some_and(|l| l.contains("rel=\"next\""));
        let body: Value = resp.json().await.expect("probe pages json");
        if page == 1 {
            first_status = status;
        }
        let Some(list) = body.as_array() else {
            break;
        };
        pages += 1;
        items.extend(list.iter().cloned());
        if !has_next {
            break;
        }
    }
    (first_status, pages, items, has_next)
}

// Whether `created_at` never increases down the list and, when `strict_ids`, `id` strictly
// decreases; unknown below two items, where order proves nothing.
fn probe_newest_first(items: &[Value], strict_ids: bool) -> String {
    if items.len() < 2 {
        return "unknown".to_string();
    }
    items
        .windows(2)
        .all(|w| {
            matches!(
                (w[0]["created_at"].as_str(), w[1]["created_at"].as_str()),
                (Some(a), Some(b)) if a >= b
            ) && (!strict_ids
                || matches!((w[0]["id"].as_u64(), w[1]["id"].as_u64()), (Some(a), Some(b)) if a > b))
        })
        .to_string()
}

fn probe_merge_sha(pull: &Value) -> Option<&str> {
    pull["merge_commit_sha"].as_str().filter(|s| !s.is_empty())
}

fn probe_counts(counts: &std::collections::BTreeMap<String, usize>) -> String {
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
fn probe_error_type_counts(body: &Value) -> String {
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
fn probe_production_counts(deployments: &[Value]) -> String {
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

// A runner-supplied number, or a panic naming the variable.
fn probe_number_setting(var: &str, raw: &str) -> u64 {
    raw.parse()
        .unwrap_or_else(|_| panic!("{var} must be a number"))
}

// A runner-supplied instant in GitHub's UTC form, which the window filter compares as text.
fn probe_instant_setting(var: &str, raw: String) -> String {
    if github_instant(&Value::String(raw.clone())).is_none() {
        panic!("{var} must be a UTC instant like 2026-01-31T09:00:00Z");
    }
    raw
}

#[test]
fn probe_number_setting_parses_a_number() {
    assert_eq!(probe_number_setting("GITHUB_PROBE_FORCED_PULL", "123"), 123);
}

#[test]
#[should_panic(expected = "GITHUB_PROBE_RERUN_RUN")]
fn probe_number_setting_refuses_a_non_number() {
    probe_number_setting("GITHUB_PROBE_RERUN_RUN", "12a");
}

#[test]
fn probe_instant_setting_returns_a_canonical_instant_unchanged() {
    let instant = "2026-09-17T07:28:43Z".to_string();
    assert_eq!(
        probe_instant_setting("GITHUB_PROBE_WINDOW_OPENED", instant.clone()),
        instant
    );
}

#[test]
#[should_panic(expected = "GITHUB_PROBE_WINDOW_OPENED")]
fn probe_instant_setting_refuses_an_offset_form() {
    probe_instant_setting(
        "GITHUB_PROBE_WINDOW_OPENED",
        "2026-09-17T10:28:43+03:00".to_string(),
    );
}

#[test]
#[should_panic(expected = "GITHUB_PROBE_WINDOW_MERGED")]
fn probe_instant_setting_refuses_an_empty_value() {
    probe_instant_setting("GITHUB_PROBE_WINDOW_MERGED", String::new());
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

// The evidence, read with Deployments: read and no Contents: the deployments list
// and its order, which deployments are production, their statuses through one `nodes(ids)`
// batch checked against REST, the closed pull requests with their merge commits, how many
// trace to a production deployment with a SUCCESS status, and whether the traced pull
// request's commit dates are all instants. Prints only counts and pull request numbers.
async fn probe_deployment_evidence(client: &reqwest::Client, token: &str, owner: &str, name: &str) {
    let (status, pages, deployments, has_next) = probe_get_pages(
        client,
        token,
        &format!("{API_BASE}/repos/{owner}/{name}/deployments"),
        &[],
        3,
    )
    .await;
    eprintln!(
        "GITHUB-PROBE deployments-list http={status} pages={pages} count={} has_next={has_next} newest_first={}",
        deployments.len(),
        probe_newest_first(&deployments, true)
    );

    eprintln!(
        "GITHUB-PROBE deployments-production counts={}",
        probe_production_counts(&deployments)
    );

    let production = deployments
        .iter()
        .filter(|d| d["production_environment"] == json!(true))
        .take(50)
        .collect::<Vec<_>>();
    let mut succeeded = Vec::new();
    if production.is_empty() {
        eprintln!("GITHUB-PROBE deployment-statuses skipped: no production deployment listed");
    } else {
        let ids = production
            .iter()
            .map(|d| d["node_id"].clone())
            .collect::<Vec<_>>();
        let (status, body) = probe_graphql(
            client,
            token,
            "query($ids:[ID!]!){ nodes(ids:$ids){ ... on Deployment{ databaseId commitOid environment \
                   statuses(first:20){ pageInfo{ hasNextPage } nodes{ state createdAt } } } } }",
            json!({ "ids": ids }),
        )
        .await;
        let nodes = body["data"]["nodes"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let identity_equal = nodes.len() == production.len()
            && nodes.iter().zip(&production).all(|(node, rest)| {
                node["databaseId"] == rest["id"]
                    && node["commitOid"] == rest["sha"]
                    && node["environment"] == rest["environment"]
            });
        let mut states = std::collections::BTreeMap::<String, usize>::new();
        for (node, rest) in nodes.iter().zip(&production) {
            let node_states = node["statuses"]["nodes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| s["state"].as_str().unwrap_or("?"))
                .collect::<Vec<_>>();
            if node_states.contains(&"SUCCESS") {
                succeeded.extend(rest["sha"].as_str());
            }
            for state in node_states {
                *states.entry(state.to_string()).or_default() += 1;
            }
        }
        eprintln!(
            "GITHUB-PROBE deployment-statuses http={status} errors={} null_nodes={} identity_equal={identity_equal} \
                 database_id_null={} statuses_has_next={} states={}",
            probe_error_type_counts(&body),
            nodes.iter().filter(|n| n.is_null()).count(),
            nodes
                .iter()
                .filter(|n| !n.is_null() && n["databaseId"].is_null())
                .count(),
            nodes
                .iter()
                .filter(|n| n["statuses"]["pageInfo"]["hasNextPage"] == json!(true))
                .count(),
            probe_counts(&states)
        );
    }

    let (status, pages, pulls, has_next) = probe_get_pages(
        client,
        token,
        &format!("{API_BASE}/repos/{owner}/{name}/pulls"),
        &[
            ("state", "closed"),
            ("sort", "created"),
            ("direction", "desc"),
        ],
        3,
    )
    .await;
    let merged = pulls
        .iter()
        .filter(|p| p["merged_at"].is_string())
        .collect::<Vec<_>>();
    eprintln!(
        "GITHUB-PROBE closed-pulls http={status} pages={pages} count={} has_next={has_next} merged={} \
             merge_sha_present={} newest_created_first={}",
        pulls.len(),
        merged.len(),
        merged.iter().filter(|p| probe_merge_sha(p).is_some()).count(),
        probe_newest_first(&pulls, false)
    );

    let traced = merged
        .iter()
        .copied()
        .filter(|p| probe_merge_sha(p).is_some_and(|sha| succeeded.contains(&sha)))
        .collect::<Vec<_>>();
    eprintln!("GITHUB-PROBE deployment-trace traced={}", traced.len());

    let Some(pull) = traced.first().or(merged.first()) else {
        eprintln!(
            "GITHUB-PROBE committer-dates pull=none commits=0 all_repository_instant=unknown"
        );
        return;
    };
    let (_, commits, _) = probe_pull_commits(client, token, owner, name, &pull["number"]).await;
    let dates = commits
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| c["commit"]["committer"]["date"].as_str())
        .collect::<Vec<_>>();
    let all_repository_instant = if dates.is_empty() {
        "unknown".to_string()
    } else {
        dates
            .iter()
            .all(|d| d.is_some_and(|d| d.ends_with('Z')))
            .to_string()
    };
    eprintln!(
        "GITHUB-PROBE committer-dates pull={} commits={} all_repository_instant={all_repository_instant}",
        pull["number"],
        dates.len()
    );
}

// How many statuses a commit carries, and nothing any of them says.
async fn probe_statuses(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    name: &str,
    sha: &str,
) -> usize {
    let body: Value = probe_request(
        client.get(format!(
            "{API_BASE}/repos/{owner}/{name}/commits/{sha}/statuses?per_page=100"
        )),
        token,
    )
    .send()
    .await
    .expect("statuses request")
    .json()
    .await
    .expect("statuses json");
    body.as_array().expect("a statuses list").len()
}

// A commit's check runs under one filter: its total_count and conclusions as name:count.
async fn probe_check_runs(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    name: &str,
    sha: &str,
    filter: &str,
) -> (Value, String) {
    let body: Value = probe_request(
        client.get(format!(
            "{API_BASE}/repos/{owner}/{name}/commits/{sha}/check-runs?per_page=100&filter={filter}"
        )),
        token,
    )
    .send()
    .await
    .expect("check-runs request")
    .json()
    .await
    .expect("check-runs json");
    let mut conclusions = std::collections::BTreeMap::<String, usize>::new();
    for run in body["check_runs"].as_array().into_iter().flatten() {
        let conclusion = run["conclusion"].as_str().unwrap_or("null").to_string();
        *conclusions.entry(conclusion).or_default() += 1;
    }
    let conclusions = if conclusions.is_empty() {
        "none".to_string()
    } else {
        conclusions
            .iter()
            .map(|(c, n)| format!("{c}:{n}"))
            .collect::<Vec<_>>()
            .join(",")
    };
    (body["total_count"].clone(), conclusions)
}
