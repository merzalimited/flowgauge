use super::*;
use crate::github::test_support::{
    client, connected_session, json_response_with_header, queued_http_server, user_body, LOGIN,
    RESET_S, TOKEN,
};
use crate::github::{begin_pull, GithubSession, MAX_LOGIN_LEN};
use serde_json::json;
use std::sync::Mutex;

#[test]
fn rate_limit_kind_reads_only_unambiguous_headers() {
    use reqwest::header::{HeaderMap, HeaderValue};
    let mut h = HeaderMap::new();
    assert_eq!(rate_limit_kind(403, &h), None);
    h.append("retry-after", HeaderValue::from_static("30"));
    assert_eq!(
        rate_limit_kind(403, &h),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: Some(30)
        })
    );
    assert_eq!(rate_limit_kind(200, &h), None);
    let mut h = HeaderMap::new();
    h.append("x-ratelimit-remaining", HeaderValue::from_static("0"));
    h.append("x-ratelimit-remaining", HeaderValue::from_static("40"));
    assert_eq!(
        rate_limit_kind(403, &h),
        None,
        "a contradictory pair is read as absent"
    );
    let h = HeaderMap::new();
    assert_eq!(
        rate_limit_kind(429, &h),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: None
        })
    );
}

fn limit_headers(pairs: &[(&str, &str)]) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in pairs {
        headers.append(
            reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            reqwest::header::HeaderValue::from_str(value).unwrap(),
        );
    }
    headers
}

#[test]
fn a_rate_limit_waits_what_github_names_then_the_spent_reset_then_a_doubling_minute() {
    const NOW_MS: u64 = 1_758_000_000_000;
    let now_s = NOW_MS / 1000;
    let wait = |pairs: &[(&str, &str)], earlier: u32| {
        rate_limit_wait(&limit_headers(pairs), NOW_MS, earlier)
    };
    let reset_in = |seconds: u64| (now_s + seconds).to_string();

    // `retry-after` wins over a spent allowance.
    assert_eq!(
        wait(
            &[
                ("retry-after", "7"),
                ("x-ratelimit-remaining", "0"),
                ("x-ratelimit-reset", &reset_in(500)),
            ],
            0
        ),
        Duration::from_secs(7)
    );
    // A spent allowance waits for its reset; a reset already past waits for nothing.
    let spent = |reset: String| {
        wait(
            &[
                ("x-ratelimit-remaining", "0"),
                ("x-ratelimit-reset", &reset),
            ],
            0,
        )
    };
    assert_eq!(spent(reset_in(90)), Duration::from_secs(90));
    assert_eq!(spent((now_s - 10).to_string()), Duration::ZERO);
    // An allowance left, however far its reset, waits a minute that doubles per earlier limit.
    let left = [
        ("x-ratelimit-remaining", "4000"),
        ("x-ratelimit-reset", "9999999999"),
    ];
    assert_eq!(
        [0, 1, 2].map(|earlier| wait(&left, earlier)),
        [60, 120, 240].map(Duration::from_secs)
    );
    // A conflicting duplicate or a non-numeric `retry-after` reads as absent, so the next rule
    // answers.
    assert_eq!(
        wait(&[("retry-after", "7"), ("retry-after", "9")], 1),
        Duration::from_secs(120)
    );
    assert_eq!(
        wait(
            &[
                ("retry-after", "soon"),
                ("x-ratelimit-remaining", "0"),
                ("x-ratelimit-reset", &reset_in(30)),
            ],
            0
        ),
        Duration::from_secs(30)
    );
    // No number is too large to wait or to compute.
    assert_eq!(
        wait(&[("retry-after", "18446744073709551615")], 0),
        Duration::from_secs(u64::MAX)
    );
    assert_eq!(
        spent("18446744073709551615".to_string()),
        Duration::from_millis(u64::MAX - NOW_MS)
    );
}

#[test]
fn a_rate_limit_is_told_by_its_headers_or_a_403_naming_a_secondary_limit() {
    let secondary = json!({ "message": "You have exceeded a secondary rate limit." });
    let plain = json!({ "message": "Resource not accessible by integration" });
    let limit = |status, pairs: &[(&str, &str)], body: &Value| {
        is_rest_rate_limit(status, &limit_headers(pairs), body)
    };
    assert!(limit(429, &[], &plain));
    assert!(limit(403, &[("x-ratelimit-remaining", "0")], &plain));
    assert!(limit(403, &[("retry-after", "30")], &plain));
    assert!(limit(403, &[("x-ratelimit-remaining", "4000")], &secondary));
    assert!(!limit(403, &[], &plain));
    assert!(!limit(403, &[("x-ratelimit-remaining", "4000")], &plain));
    assert!(!limit(500, &[], &plain));
    assert!(!limit(500, &[], &secondary));
}

// A read with a repository budget, as the repository reads begin one.
async fn budgeted<'a>(
    client: &'a reqwest::Client,
    base: &'a str,
    state: &'a GithubSession,
) -> PullCtx<'a> {
    let mut ctx = begin_pull(client, base, state, &|_| {}).await.unwrap();
    ctx.repository_budget = Some(Mutex::new(RepositoryBudget::new(REPOSITORY_REQUEST_CAP)));
    ctx
}

// The first charge of a read is undebited, so each part opens with one; dropping its guard is its
// answer.
fn charged_and_answered(ctx: &PullCtx<'_>) {
    drop(ctx.charge_core_request().expect("the first charge is made"));
}

// One answer naming `remaining` of the resource's balance, resetting at `reset`.
fn answer(ctx: &PullCtx<'_>, resource: &str, remaining: u64, reset: u64) {
    let headers = limit_headers(&[
        ("x-ratelimit-resource", resource),
        ("x-ratelimit-remaining", &remaining.to_string()),
        ("x-ratelimit-reset", &reset.to_string()),
    ]);
    ctx.refresh_repository_budget(resource == "graphql", 200, &headers, &Value::Null)
        .expect("the answer is read");
}

fn reserve_refusal() -> Option<GithubFailure> {
    Some(GithubFailure::RateLimited {
        reset: Some(RESET_S),
        retry: None,
    })
}

fn stop_reason(ctx: &PullCtx<'_>) -> Option<&'static str> {
    ctx.repository_stop().map(|stop| stop.reason)
}

#[tokio::test]
async fn a_core_answer_keeps_requests_in_flight_reserved_and_never_raises_the_balance() {
    let (http, state) = (client(), connected_session());
    let base = "http://127.0.0.1:9";

    // Out of order: three's answer is served while two is in flight, then two's older, higher
    // answer arrives last and must not raise the balance back above the reserve.
    let ctx = budgeted(&http, base, &state).await;
    charged_and_answered(&ctx);
    answer(&ctx, "core", 53, RESET_S);
    let two = ctx.charge_core_request().expect("two is charged");
    let three = ctx.charge_core_request().expect("three is charged");
    drop(three);
    answer(&ctx, "core", 51, RESET_S);
    assert_eq!(stop_reason(&ctx), None);
    drop(two);
    answer(&ctx, "core", 52, RESET_S);
    assert_eq!(ctx.charge_core_request().err(), reserve_refusal());
    assert_eq!(stop_reason(&ctx), Some("reserve"));

    // Windows: a later reset refills the balance, an earlier one is ignored.
    let ctx = budgeted(&http, base, &state).await;
    charged_and_answered(&ctx);
    answer(&ctx, "core", 51, RESET_S);
    charged_and_answered(&ctx);
    answer(&ctx, "core", 4999, RESET_S + 3600);
    charged_and_answered(&ctx);
    answer(&ctx, "core", 50, RESET_S);
    assert!(ctx.charge_core_request().is_ok());

    // Reservations: the balance an answer names, less the request still in flight, is what is
    // left to spend.
    let ctx = budgeted(&http, base, &state).await;
    charged_and_answered(&ctx);
    answer(&ctx, "core", 100, RESET_S);
    let a = ctx.charge_core_request().expect("A is charged");
    let _b = ctx.charge_core_request().expect("B is charged");
    drop(a);
    answer(&ctx, "core", 51, RESET_S);
    assert_eq!(ctx.charge_core_request().err(), reserve_refusal());
    assert_eq!(stop_reason(&ctx), Some("reserve"));

    // GraphQL is set as each answer names it: a two-point debit against one-point answers must not
    // hold serial reads lower.
    let ctx = budgeted(&http, base, &state).await;
    ctx.charge_repository_request(true).unwrap();
    answer(&ctx, "graphql", 56, RESET_S);
    for remaining in [55, 54, 53] {
        ctx.charge_repository_request(true).unwrap();
        answer(&ctx, "graphql", remaining, RESET_S);
    }
    assert!(ctx.charge_repository_request(true).is_ok());
    assert_eq!(stop_reason(&ctx), None);

    // One at a time nothing else is in flight, so the provider's figure is taken as it comes.
    let at_a_time = |remaining: u64| {
        json_response_with_header(
            200,
            &format!(
                "x-ratelimit-resource: core\r\nx-ratelimit-remaining: {remaining}\r\nx-ratelimit-reset: {RESET_S}"
            ),
            &json!({}),
        )
    };
    let server = queued_http_server(vec![at_a_time(51), at_a_time(50)]);
    let ctx = budgeted(&http, &server.base, &state).await;
    for _ in 0..2 {
        let (status, _, _) = rest_get(&ctx, &rest_path::rate_limit()).await.unwrap();
        assert_eq!(status, 200);
    }
    assert_eq!(server.raw_requests().len(), 2);
    assert_eq!(stop_reason(&ctx), None);
}

#[test]
fn user_response_refuses_a_login_outside_github_shape() {
    let h = reqwest::header::HeaderMap::new();
    assert_eq!(
        classify_user_response(200, &h, &user_body()).map(|user| user.login),
        Ok(LOGIN.into())
    );
    for body in [
        json!({ "login": LOGIN }),
        json!({ "login": LOGIN, "id": "101" }),
    ] {
        let user = classify_user_response(200, &h, &body).expect("the login is valid");
        assert_eq!(user.login, LOGIN);
        assert_eq!(
            user.user_id, None,
            "the response does not contain a numeric ID: {body}"
        );
    }
    let long = "a".repeat(MAX_LOGIN_LEN + 1);
    assert_eq!(
        classify_user_response(200, &h, &json!({ "login": long })).err(),
        Some(GithubFailure::BadJson)
    );
    assert_eq!(
        classify_user_response(200, &h, &json!({ "login": "<script>" })).err(),
        Some(GithubFailure::BadJson)
    );
    assert_eq!(
        classify_user_response(500, &h, &Value::Null).err(),
        Some(GithubFailure::HttpStatus { status: 500 })
    );
}

// A failure as the page receives it (the serde value) and as the status text and the log print it
// (Display). Generic, so the same rows pin the failure whatever type carries it.
fn assert_failure<T: serde::Serialize + std::fmt::Display>(
    failure: &T,
    wire: Value,
    display: &str,
) {
    assert_eq!(failure.to_string(), display);
    assert_eq!(
        serde_json::to_value(failure).unwrap(),
        wire,
        "{display} reaches the page as an object"
    );
}

#[test]
fn rate_limit_and_status_failures_carry_only_their_numbers() {
    use reqwest::header::{HeaderMap, HeaderValue};
    let headers = |pairs: &[(&'static str, &'static str)]| {
        let mut h = HeaderMap::new();
        for (name, value) in pairs {
            h.append(*name, HeaderValue::from_static(value));
        }
        h
    };
    let refused = |status: u16, h: &HeaderMap| classify_status(status, h).unwrap_err();

    assert_failure(
        &refused(
            403,
            &headers(&[
                ("x-ratelimit-remaining", "0"),
                ("x-ratelimit-reset", "1893456000"),
            ]),
        ),
        json!({"kind": "rate-limited", "reset": 1893456000_u64, "retry": null}),
        "rate-limited reset=1893456000",
    );
    assert_failure(
        &refused(403, &headers(&[("retry-after", "30")])),
        json!({"kind": "rate-limited", "reset": null, "retry": 30}),
        "rate-limited retry=30",
    );
    assert_failure(
        &refused(429, &headers(&[])),
        json!({"kind": "rate-limited", "reset": null, "retry": null}),
        "rate-limited",
    );
    // GitHub's headers are text it controls: a reset that is not a number is dropped, never carried.
    let hostile = refused(
        403,
        &headers(&[("x-ratelimit-remaining", "0"), ("x-ratelimit-reset", TOKEN)]),
    );
    assert_failure(
        &hostile,
        json!({"kind": "rate-limited", "reset": null, "retry": null}),
        "rate-limited",
    );
    assert!(!serde_json::to_string(&hostile).unwrap().contains(TOKEN));
    assert_failure(
        &refused(403, &headers(&[])),
        json!({"kind": "forbidden"}),
        "forbidden",
    );
    assert_failure(
        &refused(401, &headers(&[])),
        json!({"kind": "auth-revoked"}),
        "auth-revoked",
    );
    assert_failure(
        &refused(404, &headers(&[])),
        json!({"kind": "http-status", "status": 404}),
        "http-404",
    );
    assert_failure(
        &project_budget_error(Some(1893499200)),
        json!({"kind": "project-read-budget", "reset": 1893499200_u64}),
        "project-read-budget reset=1893499200",
    );
    assert_failure(
        &project_budget_error(None),
        json!({"kind": "project-read-budget", "reset": null}),
        "project-read-budget",
    );
}
