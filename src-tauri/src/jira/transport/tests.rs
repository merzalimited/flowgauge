use super::*;
use crate::http::http_client_with_timeouts;
use crate::jira::test_support::{
    oauth_request_auth, too_many_requests, too_many_requests_with_rate_limit,
};
use crate::sync::lock_field;
use crate::test_support::{scripted_http_server, ThreadLogCapture};
use serde_json::json;

#[test]
fn structured_rate_limits_keep_points_quota_separate_from_request_capacity() {
    fn fixture(values: &[(&'static str, &'static str)]) -> reqwest::header::HeaderMap {
        let mut headers = reqwest::header::HeaderMap::new();
        for (name, value) in values {
            headers.append(
                reqwest::header::HeaderName::from_static(name),
                reqwest::header::HeaderValue::from_static(value),
            );
        }
        headers
    }

    // Independent literal fixture: structured entries are mixed, reordered, repeated, and
    // padded with fields that must never become diagnostics. The request-rate remaining value
    // deliberately contradicts the points remaining value.
    let mixed = fixture(&[
        (
            "ratelimit-policy",
            "\"jira-burst-based\";q=100;w=1,\"global-app-quota\";w=3600;q=65000;raw=RAW-HEADER-SENTINEL",
        ),
        (
            "ratelimit-policy",
            "\"tenant-app-quota\";q=100000;w=3600,\"global-app-quota\";q=65000;w=3600",
        ),
        (
            "ratelimit",
            "\"tenant-app-quota\";t=500,\"global-app-quota\";t=601;r=12000;token=ATATT-super-secret-token",
        ),
        (
            "beta-ratelimit-policy",
            "\"jira-burst-based\";q=100;w=1,\"tenant-app-quota\";q=-1;w=3oops",
        ),
        (
            "beta-ratelimit",
            "\"jira-burst-based\";r=90;t=1,\"tenant-app-quota\";r=5;t=18446744073709551616",
        ),
        ("beta-ratelimit", "\"tenant-app-quota\";r=6;issue=FG-442"),
        ("x-ratelimit-limit", "350"),
        ("x-ratelimit-remaining", "42"),
        ("x-ratelimit-reset", "2026-07-25T13:15Z"),
        ("ratelimit-reason", "jira-quota-global-based"),
        ("retry-after", "7"),
        (
            "beta-ratelimit-policy",
            "\"field-secret-field-value\";q=9;w=9,\"body-private-sentinel\";q=8;w=8",
        ),
    ]);
    let reordered = fixture(&[
        ("retry-after", "7"),
        ("ratelimit-reason", "jira-quota-global-based"),
        ("x-ratelimit-reset", "2026-07-25T13:15Z"),
        ("x-ratelimit-remaining", "42"),
        ("x-ratelimit-limit", "350"),
        ("beta-ratelimit", "\"tenant-app-quota\";r=6;issue=FG-442"),
        (
            "beta-ratelimit",
            "\"tenant-app-quota\";t=18446744073709551616;r=5,\"jira-burst-based\";t=1;r=90",
        ),
        (
            "beta-ratelimit-policy",
            "\"tenant-app-quota\";w=3oops;q=-1,\"jira-burst-based\";w=1;q=100",
        ),
        (
            "ratelimit",
            "\"global-app-quota\";r=12000;t=601;token=ATATT-super-secret-token,\"tenant-app-quota\";t=500",
        ),
        (
            "ratelimit-policy",
            "\"global-app-quota\";w=3600;q=65000,\"tenant-app-quota\";w=3600;q=100000",
        ),
        (
            "ratelimit-policy",
            "\"global-app-quota\";q=65000;raw=RAW-HEADER-SENTINEL;w=3600,\"jira-burst-based\";w=1;q=100",
        ),
        (
            "beta-ratelimit-policy",
            "\"body-private-sentinel\";q=8;w=8,\"field-secret-field-value\";q=9;w=9,\"additional-policy\";q=7;w=7",
        ),
    ]);

    let observed = parse_rate_limit_headers(&mixed);
    assert_eq!(observed, parse_rate_limit_headers(&reordered));

    let global = observed
        .points
        .iter()
        .find(|p| p.family == "enforced" && p.policy == "global-app-quota")
        .expect("enforced global quota should be observed");
    assert_eq!(
        (
            global.quota,
            global.window_s,
            global.remaining,
            global.reset_s
        ),
        (Some(65_000), Some(3_600), Some(12_000), Some(601))
    );
    let tenant = observed
        .points
        .iter()
        .find(|p| p.family == "enforced" && p.policy == "tenant-app-quota")
        .expect("enforced tenant quota should be observed");
    assert_eq!(
        tenant.remaining, None,
        "X remaining must not fill missing structured points r"
    );
    let beta_tenant = observed
        .points
        .iter()
        .find(|p| p.family == "beta" && p.policy == "tenant-app-quota")
        .expect("malformed beta tenant quota should degrade to unknown fields");
    assert_eq!(
        (
            beta_tenant.quota,
            beta_tenant.window_s,
            beta_tenant.remaining,
            beta_tenant.reset_s
        ),
        (None, None, None, None)
    );
    assert_eq!(
        observed
            .points
            .iter()
            .filter_map(|p| p.remaining)
            .collect::<Vec<_>>(),
        vec![12_000],
        "only a structured points-policy r may populate points.remaining"
    );
    assert_eq!(
        observed.request.remaining,
        Some(42),
        "X remaining is request capacity only"
    );
    assert!(
        observed
            .points
            .iter()
            .all(|p| p.policy != "jira-burst-based"),
        "structured burst entries must not be labelled as points quota"
    );

    let log_text = rate_limit_log_lines("/search/jql", &observed).join("\n");
    assert_eq!(
        log_text,
        [
            "rate limit: endpoint=/search/jql points.family=beta points.policy=tenant-app-quota points.quota=unknown points.window_s=unknown points.remaining=unknown points.reset_s=unknown request.limit=350 request.remaining=42 request.reset_at=2026-07-25T13:15Z reason=jira-quota-global-based retry_after_s=7",
            "rate limit: endpoint=/search/jql points.family=enforced points.policy=global-app-quota points.quota=65000 points.window_s=3600 points.remaining=12000 points.reset_s=601 request.limit=350 request.remaining=42 request.reset_at=2026-07-25T13:15Z reason=jira-quota-global-based retry_after_s=7",
            "rate limit: endpoint=/search/jql points.family=enforced points.policy=tenant-app-quota points.quota=100000 points.window_s=3600 points.remaining=unknown points.reset_s=500 request.limit=350 request.remaining=42 request.reset_at=2026-07-25T13:15Z reason=jira-quota-global-based retry_after_s=7",
        ]
        .join("\n")
    );
    for secret in [
        "RAW-HEADER-SENTINEL",
        "ATATT-super-secret-token",
        "FG-442",
        "secret-field-value",
        "body-private-sentinel",
        "additional-policy",
        "3oops",
        "18446744073709551616",
    ] {
        assert!(
            !log_text.contains(secret),
            "sanitized log leaked {secret}: {log_text}"
        );
    }
}

#[test]
fn reset_timestamp_rejects_impossible_calendar_dates() {
    assert_eq!(
        parse_reset_at("2024-02-29T13:15Z"),
        Some("2024-02-29T13:15Z".to_string())
    );
    assert_eq!(
        parse_reset_at("2000-02-29T13:15:59Z"),
        Some("2000-02-29T13:15:59Z".to_string())
    );
    for invalid in [
        "0000-01-01T00:00Z",
        "2026-02-29T13:15Z",
        "2026-02-31T13:15Z",
        "2026-04-31T13:15:59Z",
        "2100-02-29T13:15Z",
    ] {
        assert_eq!(
            parse_reset_at(invalid),
            None,
            "impossible reset timestamp must be discarded: {invalid}"
        );
    }
}

#[tokio::test]
async fn live_json_request_emits_sanitized_rate_limit_observation() {
    let response = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: application/json\r\n",
        "RateLimit-Policy: \"global-app-quota\";q=65000;w=3600\r\n",
        "RateLimit: \"global-app-quota\";r=12000;t=601\r\n",
        "X-RateLimit-Remaining: 42\r\n",
        "Content-Length: 11\r\n",
        "Connection: close\r\n",
        "\r\n",
        "{\"ok\":true}"
    );
    let server = scripted_http_server(vec![("GET /test".to_string(), response.to_string())]);
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let capture = ThreadLogCapture::start();

    let value = get_json(
        &client,
        url,
        &RequestAuth::Fixed("Basic test-only".into()),
        "/test-rate-limit",
        &cancel,
    )
    .await
    .expect("the mock Jira response should parse");
    let observed_lines = capture
        .lines()
        .into_iter()
        .filter(|line| line.contains("endpoint=/test-rate-limit "))
        .collect::<Vec<_>>();

    assert_eq!(value, json!({ "ok": true }));
    assert_eq!(observed_lines.len(), 1);
    assert_eq!(
        observed_lines[0],
        "rate limit: endpoint=/test-rate-limit points.family=enforced points.policy=global-app-quota points.quota=65000 points.window_s=3600 points.remaining=12000 points.reset_s=601 request.limit=unknown request.remaining=42 request.reset_at=unknown reason=unknown retry_after_s=unknown"
    );
}

// The POST arm of json_request — the whole reason `body` is a parameter rather than a parallel
// POST helper, which would silently lose the 429/Retry-After/backoff/jitter/cancellable-sleep
// behaviour this one owns. Asserts BOTH halves: what reached the WIRE really was a POST
// carrying the JSON body, and the rate-limit observation is the SAME sanitized line the GET
// twin above produces from the SAME headers (only the endpoint label differs). Lines are
// collected through json_request's own emit seam — the one get_json/post_json hand to
// log::info! — so this needs no global logger and cannot race the GET twin's capture.
#[tokio::test]
async fn live_json_request_posts_the_body_and_shares_the_rate_limit_observation() {
    let response = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: application/json\r\n",
        "RateLimit-Policy: \"global-app-quota\";q=65000;w=3600\r\n",
        "RateLimit: \"global-app-quota\";r=12000;t=601\r\n",
        "X-RateLimit-Remaining: 42\r\n",
        "Content-Length: 11\r\n",
        "Connection: close\r\n",
        "\r\n",
        "{\"ok\":true}"
    );
    let server = scripted_http_server(vec![("POST /test".to_string(), response.to_string())]);
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let cancel = AtomicBool::new(false);
    let body = json!({ "issueIdsOrKeys": ["10001", "10002"], "maxResults": 1000 });
    let mut observed_lines: Vec<String> = Vec::new();

    let value = json_request(
        &client,
        url,
        &RequestAuth::Fixed("Basic test-only".into()),
        "/test-rate-limit-post",
        Some(&body),
        &cancel,
        |line| observed_lines.push(line),
    )
    .await
    .expect("the mock Jira response should parse");

    let request = lock_field(&server.requests)
        .first()
        .expect("the scripted server should have recorded the request it received")
        .clone();
    let (head, sent_body) = request
        .split_once("\r\n\r\n")
        .expect("a well-formed request");
    assert!(
        head.starts_with("POST /test HTTP/1.1"),
        "the fallback path must POST: {head}"
    );
    assert!(
        head.to_ascii_lowercase()
            .contains("content-type: application/json"),
        "body must be sent as JSON: {head}"
    );
    assert_eq!(
        serde_json::from_str::<Value>(sent_body).expect("the body on the wire should be JSON"),
        body,
        "the POST body must reach the server unchanged"
    );
    assert_eq!(value, json!({ "ok": true }));
    assert_eq!(observed_lines.len(), 1);
    assert_eq!(
        observed_lines[0],
        "rate limit: endpoint=/test-rate-limit-post points.family=enforced points.policy=global-app-quota points.quota=65000 points.window_s=3600 points.remaining=12000 points.reset_s=601 request.limit=unknown request.remaining=42 request.reset_at=unknown reason=unknown retry_after_s=unknown"
    );
}

// Hand-worked from Atlassian's RateLimit-Reason table: `jira-quota-global-based` is the app-wide
// pool every site signed in through Flowgauge shares, and API-token traffic is outside the points
// pools. So only OAuth (a renewable session or a fixed bearer) with the global reason stops at once;
// every other 429 retries and ends Throttled, offering the API-token switch only to OAuth with no
// known reason.
#[test]
fn a_429_is_classified_by_sign_in_method_and_reason() {
    let (_session, oauth) = oauth_request_auth();
    let basic = RequestAuth::Fixed("Basic test-only".into());
    let bearer = RequestAuth::Fixed("Bearer test-only".into());
    let throttled = |retry, offer_token| JiraFailure::Throttled {
        endpoint: "/e",
        retry,
        offer_token,
    };
    let shared_pool = |reset| JiraFailure::SharedPoolExhausted {
        endpoint: "/e",
        reset,
    };
    for (sign_in, auth, reason, retry_after_s, expected) in [
        (
            "basic",
            &basic,
            Some("jira-burst-based"),
            Some(7),
            throttled(Some(7), false),
        ),
        (
            "basic",
            &basic,
            Some("jira-quota-global-based"),
            Some(1200),
            throttled(Some(1200), false),
        ),
        ("basic", &basic, None, None, throttled(None, false)),
        ("oauth", &oauth, None, Some(45), throttled(Some(45), true)),
        (
            "oauth",
            &oauth,
            Some("jira-burst-based"),
            Some(2),
            throttled(Some(2), false),
        ),
        (
            "oauth",
            &oauth,
            Some("jira-quota-tenant-based"),
            None,
            throttled(None, false),
        ),
        (
            "oauth",
            &oauth,
            Some("jira-quota-global-based"),
            Some(1200),
            shared_pool(Some(1200)),
        ),
        (
            "oauth",
            &oauth,
            Some("jira-quota-global-based"),
            None,
            shared_pool(None),
        ),
        (
            "bearer",
            &bearer,
            Some("jira-quota-global-based"),
            Some(1200),
            shared_pool(Some(1200)),
        ),
        ("bearer", &bearer, None, Some(45), throttled(Some(45), true)),
    ] {
        assert_eq!(
            throttle_failure(
                "/e",
                auth,
                &RateLimitObservation {
                    reason,
                    retry_after_s,
                    ..Default::default()
                }
            ),
            expected,
            "sign_in={sign_in} reason={reason:?} retry_after_s={retry_after_s:?}"
        );
    }
}

// An OAuth request refused for the shared pool stops at once, with no backoff and no
// retry, carrying the refusal's Retry-After as the seconds until the pool resets.
#[tokio::test]
async fn an_oauth_request_refused_for_the_shared_pool_stops_after_one_request() {
    let server = scripted_http_server(vec![(
        "GET /test".to_string(),
        too_many_requests("jira-quota-global-based", 1200),
    )]);
    let (_session, auth) = oauth_request_auth();
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();

    let result = get_json(
        &client,
        url,
        &auth,
        "/test-shared-pool",
        &AtomicBool::new(false),
    )
    .await;

    assert_eq!(
        result,
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/test-shared-pool",
            reset: Some(1200),
        })
    );
    assert_eq!(server.request_lines(), vec!["GET /test"]);
}

// A shared-pool refusal with no Retry-After still says when the pool resets when its
// RateLimit header reports the global policy's reset, and it stops after one request all the same.
#[tokio::test]
async fn a_shared_pool_refusal_without_retry_after_reads_the_global_policy_reset() {
    let server = scripted_http_server(vec![(
        "GET /test".to_string(),
        too_many_requests_with_rate_limit(
            "jira-quota-global-based",
            "\"tenant-app-quota\";r=40;t=30,\"global-app-quota\";r=0;t=1200",
        ),
    )]);
    let (_session, auth) = oauth_request_auth();
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();

    let result = get_json(
        &client,
        url,
        &auth,
        "/test-shared-pool",
        &AtomicBool::new(false),
    )
    .await;

    assert_eq!(
        result,
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/test-shared-pool",
            reset: Some(1200),
        })
    );
    assert_eq!(server.request_lines(), vec!["GET /test"]);
}

// Sign-in's reads send the Connect with Jira access token as a fixed bearer, before any
// renewable session exists, and a refusal for the shared pool stops them at once all the same.
#[tokio::test]
async fn a_fixed_bearer_request_refused_for_the_shared_pool_stops_after_one_request() {
    let server = scripted_http_server(vec![(
        "GET /test".to_string(),
        too_many_requests("jira-quota-global-based", 1200),
    )]);
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();

    let result = get_json(
        &client,
        url,
        &RequestAuth::Fixed("Bearer test-only".into()),
        "/test-shared-pool",
        &AtomicBool::new(false),
    )
    .await;

    assert_eq!(
        result,
        Err(JiraFailure::SharedPoolExhausted {
            endpoint: "/test-shared-pool",
            reset: Some(1200),
        })
    );
    assert_eq!(server.request_lines(), vec!["GET /test"]);
}

// API-token traffic is outside the points pools, so the global reason is an ordinary
// limit for it: every retry is spent and the request ends Throttled with no API-token offer. Time
// is paused so the clamped backoffs pass at once, and the client has no timeouts because a paused
// clock jumps to the next pending timer while a request awaits the real loopback server.
#[tokio::test(start_paused = true)]
async fn an_api_token_request_refused_for_the_shared_pool_retries_and_ends_throttled() {
    let server = scripted_http_server(vec![(
        "GET /test".to_string(),
        too_many_requests("jira-quota-global-based", 1200),
    )]);
    let url = reqwest::Url::parse(&format!("{}/test", server.base)).unwrap();

    let result = get_json(
        &reqwest::Client::new(),
        url,
        &RequestAuth::Fixed("Basic test-only".into()),
        "/test-throttled",
        &AtomicBool::new(false),
    )
    .await;

    assert_eq!(
        result,
        Err(JiraFailure::Throttled {
            endpoint: "/test-throttled",
            retry: Some(1200),
            offer_token: false,
        })
    );
    assert_eq!(
        server.request_lines(),
        vec!["GET /test"; MAX_RETRIES as usize]
    );
}

#[test]
fn backoff_secs_clamps_retry_after_and_caps_exponential() {
    // Present Retry-After is honoured but clamped to the ceiling (no uncapped multi-day sleep).
    assert_eq!(backoff_secs(Some(5), 0), 5);
    assert_eq!(backoff_secs(Some(99_999), 0), MAX_BACKOFF_SECS);
    // Absent/unparseable → capped exponential base 2s, doubling, clamped at the ceiling.
    assert_eq!(backoff_secs(None, 0), 2);
    assert_eq!(backoff_secs(None, 1), 4);
    assert_eq!(backoff_secs(None, 2), 8);
    assert!(backoff_secs(None, 10) <= MAX_BACKOFF_SECS);
}

#[test]
fn startat_done_stops_on_islast_empty_or_present_total_only() {
    let meta = |p: Value| parse_page_meta(&p);
    // isLast true → stop.
    assert!(startat_done(&meta(json!({ "isLast": true })), 0, 100));
    // empty page → stop.
    assert!(startat_done(&meta(json!({})), 0, 0));
    // present total reached → stop; not yet reached → keep paging.
    assert!(startat_done(&meta(json!({ "total": 100 })), 50, 50));
    assert!(!startat_done(&meta(json!({ "total": 100 })), 0, 50));
    // ABSENT total on a full page is NOT a stop (the truncation bug): keep paging.
    assert!(!startat_done(&meta(json!({})), 0, 100));
    // absent isLast defaults to false (keep paging), not true.
    assert!(!startat_done(&meta(json!({ "total": 250 })), 100, 100));
}

#[test]
fn backoff_jitter_is_bounded_deterministic_and_varies_by_request() {
    let u1 = reqwest::Url::parse("https://x.atlassian.net/rest/api/3/issue/A-1/changelog").unwrap();
    let u2 = reqwest::Url::parse("https://x.atlassian.net/rest/api/3/issue/A-2/changelog").unwrap();
    // Bounded to the 0..500ms window.
    assert!(backoff_jitter_ms(&u1, 0) < 500);
    assert!(backoff_jitter_ms(&u2, 3) < 500);
    // Deterministic (no RNG) so it's testable and reproducible.
    assert_eq!(backoff_jitter_ms(&u1, 0), backoff_jitter_ms(&u1, 0));
    // Differs across concurrent per-key endpoints (spreads the herd) and across attempts.
    assert_ne!(backoff_jitter_ms(&u1, 0), backoff_jitter_ms(&u2, 0));
    assert_ne!(backoff_jitter_ms(&u1, 0), backoff_jitter_ms(&u1, 1));
}

// Regression for "no client timeout": a server that accepts the TCP connection
// but never writes a response (a stalled socket — dead network, black-holed proxy, hung
// reverse-proxy) would hang get_json's `.send().await` forever, since Cancel is only
// polled between requests/backoffs and can never interrupt an in-flight `.await`. Race the
// real call against an OUTER 5s guard so a regression (no client timeout → hang) fails this
// test via the outer timeout firing, rather than the test itself hanging indefinitely.
#[tokio::test]
async fn get_json_errs_on_a_stalled_socket_instead_of_hanging() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    // Dropped when the test ends, which lets the stall thread close the socket.
    let (_stall_until, test_end) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if let Ok((_socket, _)) = listener.accept() {
            // Accept the connection but never write a response — the stalled-socket case.
            let _ = test_end.recv();
        }
    });

    let client =
        http_client_with_timeouts(Duration::from_millis(300), Duration::from_millis(300)).unwrap();
    let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/x")).unwrap();
    let cancel = AtomicBool::new(false);
    let outer = tokio::time::timeout(
        Duration::from_secs(5),
        get_json(
            &client,
            url,
            &RequestAuth::Fixed("Basic x".into()),
            "/test",
            &cancel,
        ),
    )
    .await;

    // The OUTER 5s guard did NOT fire — the client's own ~300ms timeout returned control long
    // before it, proving the client is bounded rather than hanging on the stalled socket.
    assert!(
        outer.is_ok(),
        "get_json hung past the outer 5s guard instead of timing out"
    );
    // And the bounded call itself failed (the request errored out) rather than succeeding.
    assert!(outer.unwrap().is_err(), "expected a timeout error, got Ok");
}
