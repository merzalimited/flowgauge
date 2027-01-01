use super::*;
use crate::github::test_support::{
    begin_against, cache_row, ci_cache_body, client, connected_session, desktop_db_in, device_body,
    github_app_in, granted, other_entry, persistence, queued_http_server, record, restart,
    seed_cache_rows, serve_in_order, token_body, usage_list_body, usage_list_entry, user_body,
    user_route, FakeStore, HeldServer, SteppedClock, ACCESS, DEVICE, DEVICE_CODE, LOGIN, REFRESH,
    ROTATED_REFRESH, ROTATED_TOKEN, TOKEN, USER, USER_CODE,
};
use crate::test_support::{json_response, scripted_http_server, ProcessLogCapture, TempDir};
use rusqlite::Connection;
use serde_json::json;
use std::sync::Mutex;
use tauri::Manager;

fn held_http_server(responses: Vec<String>) -> HeldServer {
    serve_in_order(responses, Some(0))
}

fn park(state: &GithubSession, interval: u64, lifetime: Duration) {
    park_until(state, interval, Instant::now() + lifetime);
}

fn park_until(state: &GithubSession, interval: u64, deadline: Instant) {
    let epoch = {
        let mut g = lock_field(&state.cell);
        g.epoch += 1;
        g.epoch
    };
    *lock_field(&state.pending) = Some(PendingDevice {
        device_code: DEVICE_CODE.into(),
        interval,
        deadline,
        epoch,
    });
}

// ---- T1: the device-code answer ---------------------------------------------------------

#[tokio::test]
async fn device_begin_parses_code_response_and_parks_the_flow() {
    let server = scripted_http_server(vec![(DEVICE.into(), json_response(200, &device_body(5)))]);
    let state = GithubSession::default();
    let opened = Mutex::new(None);
    let begin = device_begin_impl(&client(), &server.base, &state, |url| {
        *lock_field(&opened) = Some(url.to_string());
        true
    })
    .await
    .unwrap();
    assert_eq!(begin.user_code, USER_CODE);
    assert_eq!(begin.verification_uri, "https://github.com/login/device");
    assert_eq!(begin.expires_in, 900);
    assert_eq!(begin.interval, 5);
    assert!(begin.browser_opened);
    assert_eq!(
        lock_field(&opened).as_deref(),
        Some("https://github.com/login/device")
    );
    let pending = lock_field(&state.pending);
    let parked = pending.as_ref().expect("the flow is parked for the wait");
    assert_eq!(parked.device_code, DEVICE_CODE);
    assert_eq!(parked.interval, 5);
    assert_eq!(parked.epoch, lock_field(&state.cell).epoch);
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    assert!(
        raw[0].contains("client_id="),
        "the form names the client id: {}",
        raw[0]
    );
    assert!(raw[0]
        .to_ascii_lowercase()
        .contains("accept: application/json"));
}

#[tokio::test]
async fn device_begin_keeps_the_flow_when_the_browser_will_not_open() {
    let server = scripted_http_server(vec![(DEVICE.into(), json_response(200, &device_body(5)))]);
    let state = GithubSession::default();
    let begin = device_begin_impl(&client(), &server.base, &state, |_| false)
        .await
        .unwrap();
    assert!(!begin.browser_opened);
    assert_eq!(begin.user_code, USER_CODE);
    assert!(lock_field(&state.pending).is_some());
}

#[test]
fn device_code_response_is_refused_outside_its_bounds() {
    let ok = parse_device_code(&device_body(5)).unwrap();
    assert_eq!(ok.expires_in, 900);
    let mut off_host = device_body(5);
    off_host["verification_uri"] = json!("https://github.com.evil.example/login/device");
    assert_eq!(
        parse_device_code(&off_host).err(),
        Some(GithubFailure::BadJson)
    );
    let mut runaway = device_body(5);
    runaway["interval"] = json!(MAX_POLL_INTERVAL_S + 1);
    assert_eq!(
        parse_device_code(&runaway).err(),
        Some(GithubFailure::BadJson)
    );
    let mut missing = device_body(5);
    missing.as_object_mut().unwrap().remove("device_code");
    assert_eq!(
        parse_device_code(&missing).err(),
        Some(GithubFailure::BadJson)
    );
    assert_eq!(
        parse_device_code(&json!("not an object")).err(),
        Some(GithubFailure::BadJson)
    );
}

#[tokio::test]
async fn device_begin_reports_a_non_json_answer() {
    let server = scripted_http_server(vec![(
        DEVICE.into(),
        "HTTP/1.1 200 Scripted\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>"
            .into(),
    )]);
    let state = GithubSession::default();
    assert_eq!(
        begin_against(&server, &state).await.err(),
        Some(GithubFailure::BadJson)
    );
    assert!(lock_field(&state.pending).is_none());
}

// ---- T2: the poll error table -----------------------------------------------------------

#[test]
fn token_response_classifies_each_documented_error() {
    let err = |e: &str| json!({ "error": e, "error_description": "…" });
    assert_eq!(
        classify_token_response(200, &err("authorization_pending")),
        Poll::Pending
    );
    assert_eq!(
        classify_token_response(200, &err("slow_down")),
        Poll::SlowDown(None)
    );
    assert_eq!(
        classify_token_response(200, &json!({ "error": "slow_down", "interval": 10 })),
        Poll::SlowDown(Some(10))
    );
    for expired in ["expired_token", "token_expired"] {
        assert_eq!(
            classify_token_response(200, &err(expired)),
            Poll::Error(GithubFailure::ExpiredCode)
        );
    }
    assert_eq!(
        classify_token_response(200, &err("access_denied")),
        Poll::Error(GithubFailure::AccessDenied)
    );
    for (config, reason) in [
        (
            "device_flow_disabled",
            DeviceFlowConfigReason::DeviceFlowDisabled,
        ),
        (
            "incorrect_client_credentials",
            DeviceFlowConfigReason::IncorrectClientCredentials,
        ),
        (
            "incorrect_device_code",
            DeviceFlowConfigReason::IncorrectDeviceCode,
        ),
        (
            "unsupported_grant_type",
            DeviceFlowConfigReason::UnsupportedGrantType,
        ),
    ] {
        assert_eq!(
            classify_token_response(200, &err(config)),
            Poll::Error(GithubFailure::DeviceFlowConfig { reason })
        );
    }
    assert_eq!(
        classify_token_response(200, &err("something_new")),
        Poll::Error(GithubFailure::BadJson)
    );
    assert_eq!(
        classify_token_response(502, &json!({})),
        Poll::Error(GithubFailure::HttpStatus { status: 502 })
    );
    assert_eq!(
        classify_token_response(200, &token_body()),
        Poll::Token {
            token: TOKEN.into(),
            expires_in: 28800,
            refresh: REFRESH.into()
        }
    );
    let mut permanent = token_body();
    permanent.as_object_mut().unwrap().remove("expires_in");
    assert_eq!(
        classify_token_response(200, &permanent),
        Poll::Error(GithubFailure::DeviceFlowConfig {
            reason: DeviceFlowConfigReason::NonExpiringToken
        })
    );
    let mut mac = token_body();
    mac["token_type"] = json!("mac");
    assert_eq!(
        classify_token_response(200, &mac),
        Poll::Error(GithubFailure::BadJson)
    );
}

#[tokio::test]
async fn device_wait_surfaces_a_refused_grant_and_installs_nothing() {
    let server = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(200, &json!({ "error": "access_denied" })),
    )]);
    let state = GithubSession::default();
    park(&state, 1, Duration::from_secs(30));
    let r = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await;
    assert_eq!(r.err(), Some(GithubFailure::AccessDenied));
    assert!(lock_field(&state.cell).current.is_none());
    assert!(
        lock_field(&state.pending).is_none(),
        "the wait consumed the parked flow"
    );
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 1);
    assert!(raw[0].contains(&format!("device_code={DEVICE_CODE}")));
    assert!(raw[0].contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"));
}

#[tokio::test]
async fn device_wait_with_nothing_parked_fails_closed() {
    let server = scripted_http_server(vec![]);
    let state = GithubSession::default();
    let r = device_wait_impl(&client(), &server.base, &server.base, &state, &WallClock).await;
    assert_eq!(r.err(), Some(GithubFailure::NoPending));
    assert!(server.raw_requests().is_empty());
}

#[tokio::test]
async fn device_wait_keeps_polling_through_pending_until_the_code_expires() {
    let server = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(200, &json!({ "error": "authorization_pending" })),
    )]);
    let state = GithubSession::default();
    let clock = SteppedClock::new();
    park_until(&state, 1, clock.now() + Duration::from_millis(2500));
    let r = device_wait_impl(&client(), &server.base, &server.base, &state, &clock).await;
    assert_eq!(r.err(), Some(GithubFailure::ExpiredCode));
    assert_eq!(
        server.raw_requests().len(),
        2,
        "pending is a continue, not an exit"
    );
    assert!(lock_field(&state.cell).current.is_none());
}

#[tokio::test]
async fn device_wait_installs_the_token_and_reports_the_login() {
    let server = scripted_http_server(vec![
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    let state = GithubSession::default();
    park(&state, 1, Duration::from_secs(30));
    let epoch_before = lock_field(&state.cell).epoch;
    let c = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await
    .unwrap();
    assert_eq!(c.login, LOGIN);
    assert_eq!(serde_json::to_value(&c).unwrap()["userId"], "1");
    let g = lock_field(&state.cell);
    let s = g.current.as_ref().expect("installed");
    assert!(remaining_secs(s.expires_at) > 28700);
    assert_eq!(s.token, TOKEN);
    assert_eq!(s.login, LOGIN);
    assert_eq!(g.epoch, epoch_before + 1, "an install bumps the epoch");
    let raw = server.raw_requests();
    let user = raw
        .iter()
        .find(|r| r.starts_with("GET /user"))
        .expect("the who-am-i read");
    assert!(
        user.contains(&format!("authorization: Bearer {TOKEN}"))
            || user.contains(&format!("Authorization: Bearer {TOKEN}"))
    );
    assert!(user.contains("2022-11-28"));
    assert!(user.to_ascii_lowercase().contains("user-agent: flowgauge/"));
}

#[tokio::test]
async fn cancel_interrupts_the_wait() {
    let server = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(200, &json!({ "error": "authorization_pending" })),
    )]);
    let state = GithubSession::default();
    park(&state, 30, Duration::from_secs(60));
    state.cancel.store(true, Ordering::SeqCst);
    let r = device_wait_impl(&client(), &server.base, &server.base, &state, &WallClock).await;
    assert_eq!(r.err(), Some(GithubFailure::Cancelled));
    assert!(server.raw_requests().is_empty());
}

// A failure as the page receives it (the serde value) and as the status text and the log print it
// (Display). Generic, so the same rows pin the failure whatever type carries it. Neither form may
// carry the credential or the device code the wait holds.
fn assert_failure<T: serde::Serialize + std::fmt::Display>(
    failure: &T,
    wire: Value,
    display: &str,
) {
    assert_eq!(failure.to_string(), display);
    let sent = serde_json::to_value(failure).unwrap();
    assert_eq!(sent, wire, "{display} reaches the page as an object");
    for secret in [TOKEN, DEVICE_CODE] {
        assert!(!sent.to_string().contains(secret));
        assert!(!failure.to_string().contains(secret));
    }
}

#[tokio::test]
async fn device_wait_failures_reach_the_page_as_kinds() {
    let rows = [
        (
            200,
            json!({ "error": "access_denied" }),
            json!({"kind": "access-denied"}),
            "access-denied",
        ),
        (
            200,
            json!({ "error": "expired_token" }),
            json!({"kind": "expired-code"}),
            "expired-code",
        ),
        (
            200,
            json!({ "error": "incorrect_device_code" }),
            json!({"kind": "device-flow-config", "reason": "incorrect_device_code"}),
            "device-flow-config:incorrect_device_code",
        ),
        // An error GitHub never documented is text it controls: it names nothing, so no reason
        // is carried.
        (
            200,
            json!({ "error": TOKEN }),
            json!({"kind": "bad-json"}),
            "bad-json",
        ),
        (
            500,
            json!({}),
            json!({"kind": "http-status", "status": 500}),
            "http-500",
        ),
    ];
    for (status, answer, wire, display) in rows {
        let server = serve_in_order(vec![json_response(status, &answer)], None);
        let state = GithubSession::default();
        let clock = SteppedClock::new();
        park_until(&state, 1, clock.now() + Duration::from_secs(30));
        let Err(failure) =
            device_wait_impl(&client(), &server.base, &server.base, &state, &clock).await
        else {
            panic!("the wait ends in a failure");
        };
        assert_failure(&failure, wire, display);
    }
}

#[test]
fn token_lifetime_is_capped_at_eight_hours() {
    let mut body = token_body();
    body["expires_in"] = json!(u64::MAX);
    assert_eq!(
        classify_token_response(200, &body),
        Poll::Token {
            token: TOKEN.into(),
            expires_in: MAX_TOKEN_LIFETIME_S,
            refresh: REFRESH.into()
        }
    );
    body["expires_in"] = json!(600);
    assert_eq!(
        classify_token_response(200, &body),
        Poll::Token {
            token: TOKEN.into(),
            expires_in: 600,
            refresh: REFRESH.into()
        }
    );
}

#[test]
fn a_token_without_a_refresh_token_is_malformed_and_bad_refresh_token_ends_the_sign_in() {
    let mut body = token_body();
    body.as_object_mut().unwrap().remove("refresh_token");
    assert_eq!(
        classify_token_response(200, &body),
        Poll::Error(GithubFailure::BadJson)
    );
    assert_eq!(
        classify_token_response(400, &json!({ "error": "bad_refresh_token" })),
        Poll::Error(GithubFailure::AuthExpired)
    );
}

// ---- T3: slow_down pacing ---------------------------------------------------------------

#[test]
fn slow_down_extends_the_interval_and_never_shortens_it() {
    assert_eq!(next_interval(5, None), 10);
    assert_eq!(next_interval(5, Some(12)), 12);
    assert_eq!(
        next_interval(10, Some(3)),
        10,
        "a hint never shortens the gap"
    );
    assert_eq!(next_interval(59, None), 64);
    assert_eq!(
        next_interval(5, Some(600)),
        600,
        "an honest hint past a minute is honoured, not clipped"
    );
    assert_eq!(next_interval(5, Some(10_000)), MAX_CODE_LIFETIME_S);
}

// The wire path applies the hint, not merely the +5 fallback: an initial interval of 1 s, a
// hint of 3 s and a 4.5 s code give requests at 1 s and 4 s of stepped-clock time, then
// `expired-code` at the deadline (the slowed sleep is cut short, never past it). Ignoring the
// hint would sleep 6 s and make one request; ignoring slow_down altogether would make four.
#[tokio::test]
async fn a_slow_down_hint_is_honoured_on_the_wire() {
    let server = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(200, &json!({ "error": "slow_down", "interval": 3 })),
    )]);
    let state = GithubSession::default();
    let clock = SteppedClock::new();
    park_until(&state, 1, clock.now() + Duration::from_millis(4500));
    let r = device_wait_impl(&client(), &server.base, &server.base, &state, &clock).await;
    assert_eq!(r.err(), Some(GithubFailure::ExpiredCode));
    assert_eq!(
        server.request_lines(),
        vec![ACCESS.to_string(), ACCESS.to_string()]
    );
}

// ---- T4: the epoch guard ----------------------------------------------------------------

#[test]
fn commit_if_current_writes_only_when_epoch_unchanged() {
    let session = || Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(60),
        refresh: String::new(),
    };
    let mut cell = SessionCell {
        epoch: 4,
        ..Default::default()
    };
    assert_eq!(
        commit_if_current(&mut cell, 3, session()).err().as_deref(),
        Some("superseded")
    );
    assert!(cell.current.is_none());
    assert!(commit_if_current(&mut cell, 4, session()).is_ok());
    assert!(cell.current.is_some());
    assert_eq!(cell.epoch, 5);
}

// The latest sign-in attempt wins: a wait whose token arrives after a newer begin installs nothing,
// and the newer flow stays parked for its own wait.
#[tokio::test]
async fn a_stale_sign_in_attempt_cannot_write_the_session() {
    let older_begin =
        scripted_http_server(vec![(DEVICE.into(), json_response(200, &device_body(1)))]);
    let newer_begin =
        scripted_http_server(vec![(DEVICE.into(), json_response(200, &device_body(5)))]);
    let server = held_http_server(vec![
        json_response(200, &token_body()),
        json_response(200, &user_body()),
    ]);
    let state = std::sync::Arc::new(GithubSession::default());
    begin_against(&older_begin, &state).await.unwrap();
    let waiting = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let wait = tokio::spawn(async move {
        device_wait_impl(&client(), &base, &base, &waiting, &SteppedClock::new()).await
    });
    server.wait_received().await;
    begin_against(&newer_begin, &state).await.unwrap();
    server.release();
    let r = wait.await.unwrap();
    assert_eq!(r.err(), Some(GithubFailure::Superseded));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "the older attempt's token is not installed"
    );
    let epoch = lock_field(&state.cell).epoch;
    assert_eq!(
        lock_field(&state.pending).as_ref().map(|p| p.epoch),
        Some(epoch),
        "the newer flow stays parked for its own wait"
    );
}

#[tokio::test]
async fn a_disconnect_during_the_wait_supersedes_the_install() {
    let server = held_http_server(vec![
        json_response(200, &token_body()),
        json_response(200, &user_body()),
    ]);
    let state = std::sync::Arc::new(GithubSession::default());
    park(&state, 1, Duration::from_secs(30));
    let waiting = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let wait = tokio::spawn(async move {
        device_wait_impl(&client(), &base, &base, &waiting, &SteppedClock::new()).await
    });
    server.wait_received().await;
    // Bump the epoch without setting the cancel bit, so the wait runs on to its commit and the
    // guard, not the cancel, is what refuses the install.
    drop_current(&mut lock_field(&state.cell));
    server.release();
    let r = wait.await.unwrap();
    assert_eq!(r.err(), Some(GithubFailure::Superseded));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "no token installed"
    );
}

// A cancel that lands while the token request is in flight (the sleeps are over, so only the
// install can see it) refuses the token.
#[tokio::test]
async fn a_cancel_during_the_token_request_refuses_the_install() {
    let server = held_http_server(vec![
        json_response(200, &token_body()),
        json_response(200, &user_body()),
    ]);
    let state = std::sync::Arc::new(GithubSession::default());
    park(&state, 1, Duration::from_secs(30));
    let waiting = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let wait = tokio::spawn(async move {
        device_wait_impl(&client(), &base, &base, &waiting, &SteppedClock::new()).await
    });
    server.wait_received().await;
    cancel_impl(&state);
    server.release();
    let r = wait.await.unwrap();
    assert_eq!(r.err(), Some(GithubFailure::Cancelled));
    assert!(lock_field(&state.cell).current.is_none());
}

#[test]
fn install_if_current_refuses_a_cancelled_flow_before_the_epoch_check() {
    let state = GithubSession::default();
    let session = Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(60),
        refresh: String::new(),
    };
    state.cancel.store(true, Ordering::SeqCst);
    assert_eq!(
        install_if_current(&state, 0, session).err(),
        Some(GithubFailure::Cancelled)
    );
    assert!(lock_field(&state.cell).current.is_none());
}

// A begin whose device-code request outlives a disconnect parks nothing: the disconnect moved
// the epoch the begin was stamped with before the request went out.
#[tokio::test]
async fn a_begin_that_outlives_a_disconnect_parks_nothing() {
    let server = held_http_server(vec![json_response(200, &device_body(5))]);
    let state = std::sync::Arc::new(GithubSession::default());
    let beginning = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let begin =
        tokio::spawn(
            async move { device_begin_impl(&client(), &base, &beginning, |_| true).await },
        );
    server.wait_received().await;
    disconnect_impl(&state, None);
    server.release();
    let r = begin.await.unwrap();
    assert_eq!(r.err(), Some(GithubFailure::Superseded));
    assert!(lock_field(&state.pending).is_none());
}

// A check whose who-am-i request outlives a disconnect and a reconnect neither reports the
// old credential valid nor drops the new one when GitHub says the old one is revoked.
#[tokio::test]
async fn a_check_that_outlives_a_reconnect_leaves_the_new_session_alone() {
    let server = held_http_server(vec![json_response(
        401,
        &json!({ "message": "Bad credentials" }),
    )]);
    let state = std::sync::Arc::new(GithubSession::default());
    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    });
    let checking = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let check = tokio::spawn(async move { check_impl(&client(), &base, &checking).await });
    server.wait_received().await;
    disconnect_impl(&state, None);
    let fresh = Session {
        token: "ghu_fresh".into(),
        login: "hubot".into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    };
    let epoch = lock_field(&state.cell).epoch;
    commit_if_current(&mut lock_field(&state.cell), epoch, fresh).unwrap();
    server.release();
    let r = check.await.unwrap();
    assert_eq!(r.err(), Some(GithubFailure::NotConnected));
    assert_eq!(
        lock_field(&state.cell)
            .current
            .as_ref()
            .map(|s| s.login.as_str()),
        Some("hubot"),
        "the reconnected session survives the stale check"
    );
}

// The sequential half of the fence: a check that captured the old epoch and then heard
// "revoked" is refused and leaves the credential that replaced its own untouched, while a
// current check hearing the same drops the credential it spoke for.
#[test]
fn a_stale_revoked_check_leaves_the_replacement_credential_alone() {
    let state = GithubSession::default();
    let session = |login: &str| Session {
        token: TOKEN.into(),
        login: login.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    };
    commit_if_current(&mut lock_field(&state.cell), 0, session(LOGIN)).unwrap();
    let stale = lock_field(&state.cell).epoch;
    disconnect_impl(&state, None);
    let epoch = lock_field(&state.cell).epoch;
    commit_if_current(&mut lock_field(&state.cell), epoch, session("hubot")).unwrap();
    let r = settle_check(&state, stale, Err(GithubFailure::AuthRevoked));
    assert_eq!(r.err(), Some(GithubFailure::NotConnected));
    let login = |state: &GithubSession| {
        lock_field(&state.cell)
            .current
            .as_ref()
            .map(|s| s.login.clone())
    };
    assert_eq!(login(&state).as_deref(), Some("hubot"));
    let current = lock_field(&state.cell).epoch;
    let r = settle_check(&state, current, Err(GithubFailure::AuthRevoked));
    assert_eq!(r.err(), Some(GithubFailure::AuthRevoked));
    assert_eq!(
        login(&state),
        None,
        "a current revoked check drops the credential"
    );
}

#[test]
fn a_check_whose_token_lapsed_while_github_answered_is_lapsed_not_valid() {
    let state = GithubSession::default();
    commit_if_current(
        &mut lock_field(&state.cell),
        0,
        Session {
            token: TOKEN.into(),
            login: LOGIN.into(),
            user_id: None,
            expires_at: SystemTime::now() + Duration::from_secs(3600),
            refresh: String::new(),
        },
    )
    .unwrap();
    let epoch = lock_field(&state.cell).epoch;
    // GitHub said the token was fine, but its eight hours ran out while GitHub was answering:
    // the page must hear "lapsed", never "valid" with nothing left.
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
    let user = AuthenticatedUser {
        login: LOGIN.into(),
        user_id: None,
    };
    let r = settle_check(&state, epoch, Ok(user));
    assert_eq!(r.err(), Some(GithubFailure::AuthLapsed));
    assert!(
        lock_field(&state.cell).current.is_some(),
        "a credential that lapsed at settlement is kept for the next renewal"
    );
}

#[test]
fn disconnect_clears_everything_and_cancels() {
    let state = GithubSession::default();
    park(&state, 5, Duration::from_secs(60));
    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(60),
        refresh: String::new(),
    });
    disconnect_impl(&state, None);
    assert!(lock_field(&state.cell).current.is_none());
    assert!(lock_field(&state.pending).is_none());
    assert!(state.cancel.load(Ordering::SeqCst));
    let status = session_status_impl(&state);
    assert!(!status.connected && status.login.is_none());
}

// Mutations: skip `clear_all`; drop `secure_delete`.
#[test]
fn disconnect_clears_both_rows() {
    let tmp = TempDir::new("disconnect-rows");
    let path = desktop_db_in(&tmp);
    let list = usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() }));
    let verdicts = ci_cache_body(LOGIN, &[], json!({}));
    seed_cache_rows(
        &path,
        &[
            ("usage_list", &serde_json::to_vec(&list).unwrap()),
            ("ci", &serde_json::to_vec(&verdicts).unwrap()),
        ],
    );
    let holds_title = || {
        let title = b"Closed work";
        std::fs::read(&path)
            .unwrap()
            .windows(title.len())
            .any(|bytes| bytes == title)
    };
    assert!(holds_title(), "the seeded title is in the file");

    let unremoved = disconnect_impl(&connected_session(), Some(&tmp.0));
    assert!(unremoved.is_empty(), "{unremoved:?}");
    for name in ["usage_list", "ci"] {
        assert!(cache_row(&path, name).is_none(), "the {name} row is gone");
    }
    assert!(!holds_title(), "and so are the bytes it held");
}

// What the page receives when a parked device sign-in completes against `base`.
async fn sign_in_answer(base: &str, state: &GithubSession) -> Value {
    park(state, 1, Duration::from_secs(30));
    let connected = device_wait_impl(&client(), base, base, state, &SteppedClock::new())
        .await
        .expect("the sign-in succeeds");
    serde_json::to_value(connected).unwrap()
}

// The app started over `list` in the file an earlier version left, with `verdicts` saved as its CI
// row.
fn app_holding(
    tmp: &TempDir,
    list: &[u8],
    verdicts: &[u8],
) -> tauri::App<tauri::test::MockRuntime> {
    std::fs::write(tmp.0.join("github-usage-pull-request-list.json"), list).unwrap();
    let app = github_app_in(&tmp.0);
    crate::github::start_saved_data(app.handle());
    let path = desktop_db_in(tmp);
    assert!(
        cache_row(&path, "usage_list").as_deref() == Some(list),
        "the start imports the list"
    );
    seed_cache_rows(&path, &[("ci", verdicts)]);
    app
}

// Mutations: remove the clear; drop the login comparison; keep a corrupt row; clear before the
// epoch check; leave the flag false in `Connected`; take the flag on read, in `device_wait_impl`
// and in `session_status_impl`, each in turn; keep the earlier flag when a clear succeeds.
#[tokio::test]
async fn a_sign_in_keeps_only_its_own_rows() {
    let list_of = |login: &str| {
        let list = usage_list_body(login, json!({ "R_USAGE": usage_list_entry() }));
        serde_json::to_vec(&list).unwrap()
    };
    let verdicts_of = |login: &str| {
        let verdicts = ci_cache_body(login, &[], json!({ "PR_81": other_entry() }));
        serde_json::to_vec(&verdicts).unwrap()
    };
    let server = scripted_http_server(vec![
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);

    for (case, list, verdicts, kept) in [
        (
            "another login's list",
            list_of("hubot"),
            verdicts_of(LOGIN),
            "ci",
        ),
        (
            "another login's verdicts",
            list_of(LOGIN),
            verdicts_of("hubot"),
            "usage_list",
        ),
        (
            "corrupt verdicts",
            list_of(LOGIN),
            b"{".to_vec(),
            "usage_list",
        ),
    ] {
        let tmp = TempDir::new("sign-in-rows");
        let path = desktop_db_in(&tmp);
        let app = app_holding(&tmp, &list, &verdicts);
        let answer = sign_in_answer(&server.base, &app.state::<GithubSession>()).await;
        for (name, saved) in [("usage_list", list), ("ci", verdicts)] {
            let row = cache_row(&path, name);
            if name == kept {
                assert!(row == Some(saved), "{case}: the {name} row stays as it was");
            } else {
                assert!(row.is_none(), "{case}: the {name} row goes");
            }
        }
        assert_eq!(answer.get("savedDataKept"), None, "{case}");
    }

    // A Disconnect while the token request is held supersedes the sign-in, so it clears nothing.
    let tmp = TempDir::new("sign-in-rows");
    let path = desktop_db_in(&tmp);
    let (list, verdicts) = (list_of("hubot"), verdicts_of("hubot"));
    let app = app_holding(&tmp, &list, &verdicts);
    let state = app.state::<GithubSession>();
    let held = held_http_server(vec![
        json_response(200, &token_body()),
        json_response(200, &user_body()),
    ]);
    park(&state, 1, Duration::from_secs(30));
    let (http, clock) = (client(), SteppedClock::new());
    let (answer, ()) = tokio::join!(
        device_wait_impl(&http, &held.base, &held.base, &state, &clock),
        async {
            held.wait_received().await;
            drop_current(&mut lock_field(&state.cell));
            held.release();
        }
    );
    assert_eq!(answer.err(), Some(GithubFailure::Superseded));
    for (name, saved) in [("usage_list", list), ("ci", verdicts)] {
        assert!(
            cache_row(&path, name) == Some(saved),
            "a superseded sign-in keeps the {name} row"
        );
    }

    // Another program holds the database, so the row cannot go, and the sign-in says so until the
    // next one.
    let tmp = TempDir::new("sign-in-rows");
    let path = desktop_db_in(&tmp);
    let list = list_of("hubot");
    let app = app_holding(&tmp, &list, &verdicts_of(LOGIN));
    let state = app.state::<GithubSession>();
    let status = || serde_json::to_value(session_status_impl(&state)).unwrap();
    let holder = Connection::open(&path).unwrap();
    holder.execute_batch("BEGIN IMMEDIATE").unwrap();
    let answer = sign_in_answer(&server.base, &state).await;
    assert_eq!(answer["savedDataKept"], true, "{answer}");
    for read in ["first", "second"] {
        let status = status();
        assert_eq!(status["connected"], true, "{read} read: {status}");
        assert_eq!(status["savedDataKept"], true, "{read} read: {status}");
    }
    drop(holder);
    assert!(
        cache_row(&path, "usage_list") == Some(list),
        "the row the sign-in could not clear is still there"
    );

    let answer = sign_in_answer(&server.base, &state).await;
    assert_eq!(answer.get("savedDataKept"), None, "{answer}");
    let status = status();
    assert_eq!(status["connected"], true, "{status}");
    assert_eq!(status.get("savedDataKept"), None, "{status}");
    assert!(
        cache_row(&path, "usage_list").is_none(),
        "the next sign-in clears it"
    );
}

// ---- status, expiry and the check -------------------------------------------------------

#[test]
fn session_status_reports_the_login_and_never_the_token() {
    let state = GithubSession::default();
    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(120),
        refresh: String::new(),
    });
    let live = session_status_impl(&state);
    assert!(live.connected);
    assert_eq!(live.login.as_deref(), Some(LOGIN));
    let status_json = serde_json::to_string(&live).unwrap();
    assert!(
        !status_json.contains(TOKEN),
        "the status never carries the token"
    );
}

#[tokio::test]
async fn a_successful_check_updates_the_account_id_reported_after_webview_reload() {
    let state = GithubSession::default();
    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: Some("1".into()),
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    });
    let initial_status = serde_json::to_value(session_status_impl(&state)).unwrap();
    assert_eq!(initial_status.get("userId"), Some(&json!("1")));

    let server = serve_in_order(
        vec![
            json_response(200, &json!({ "login": "renamed-user" })),
            json_response(200, &json!({ "login": "renamed-user", "id": 1 })),
        ],
        None,
    );
    let client = client();
    let checked = check_impl(&client, &server.base, &state).await.unwrap();
    let checked = serde_json::to_value(checked).unwrap();
    assert_eq!(checked["login"], json!("renamed-user"));
    assert_eq!(checked.get("userId"), Some(&Value::Null));

    let status = serde_json::to_value(session_status_impl(&state)).unwrap();
    assert_eq!(
        status.get("userId"),
        Some(&Value::Null),
        "status after webview reload must report the unavailable account ID"
    );
    assert_eq!(status["connected"], json!(true));
    assert_eq!(status["login"], json!(LOGIN));

    let checked = check_impl(&client, &server.base, &state).await.unwrap();
    let checked = serde_json::to_value(checked).unwrap();
    assert_eq!(checked.get("userId"), Some(&json!("1")));
    let status = serde_json::to_value(session_status_impl(&state)).unwrap();
    assert_eq!(status.get("userId"), Some(&json!("1")));
    assert_eq!(status["connected"], json!(true));
    assert_eq!(status["login"], json!(LOGIN));
}

#[tokio::test]
async fn check_maps_revoked_rate_limited_forbidden_and_expired() {
    let install = |state: &GithubSession, secs: u64| {
        lock_field(&state.cell).current = Some(Session {
            token: TOKEN.into(),
            login: LOGIN.into(),
            user_id: None,
            expires_at: SystemTime::now() + Duration::from_secs(secs),
            refresh: String::new(),
        });
    };
    let revoked = scripted_http_server(vec![(
        USER.into(),
        json_response(401, &json!({ "message": "Bad credentials" })),
    )]);
    let state = GithubSession::default();
    install(&state, 3600);
    let r = check_impl(&client(), &revoked.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::AuthRevoked));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "a revoked token is dropped"
    );

    let limited = scripted_http_server(vec![(
        USER.into(),
        "HTTP/1.1 403 Scripted\r\nContent-Type: application/json\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758000000\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".into(),
    )]);
    install(&state, 3600);
    let r = check_impl(&client(), &limited.base, &state).await;
    assert_eq!(
        r.err(),
        Some(GithubFailure::RateLimited {
            reset: Some(1758000000),
            retry: None
        })
    );
    assert!(
        lock_field(&state.cell).current.is_some(),
        "a rate limit keeps the token"
    );

    let forbidden = scripted_http_server(vec![(
        USER.into(),
        json_response(
            403,
            &json!({ "message": "Resource not accessible by integration" }),
        ),
    )]);
    let r = check_impl(&client(), &forbidden.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::Forbidden));
    assert!(lock_field(&state.cell).current.is_some());

    let fine = scripted_http_server(vec![user_route()]);
    let c = check_impl(&client(), &fine.base, &state).await.unwrap();
    assert_eq!(c.login, LOGIN);

    install(&state, 0);
    let r = check_impl(&client(), &fine.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::AuthExpired));
    assert!(lock_field(&state.cell).current.is_none());
    assert_eq!(
        fine.raw_requests().len(),
        1,
        "an expired token is refused locally"
    );

    let r = check_impl(&client(), &fine.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::NotConnected));
}

// A check re-reads GET /user under the held token, so with no live credential it refuses before
// the request: nothing held, a token that lapsed, then nothing held again once it is dropped.
#[tokio::test]
async fn a_check_read_without_a_live_credential_asks_nothing() {
    let server = queued_http_server(vec![user_route().1]);
    let state = GithubSession::default();
    let r = check_impl(&client(), &server.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::NotConnected));

    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now(),
        refresh: String::new(),
    });
    let r = check_impl(&client(), &server.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::AuthExpired));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "the lapsed credential is dropped, not spent"
    );

    let r = check_impl(&client(), &server.base, &state).await;
    assert_eq!(r.err(), Some(GithubFailure::NotConnected));
    assert!(
        server.raw_requests().is_empty(),
        "a check with no live credential asks GitHub nothing"
    );
}

// Red until the owner registers the app and pastes its Client ID over the placeholder.
#[test]
fn client_id_is_a_registered_github_app_client_id() {
    assert!(
        CLIENT_ID.starts_with("Iv")
            && CLIENT_ID.len() >= 20
            && CLIENT_ID
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.'),
        "CLIENT_ID is not a registered GitHub App client id: {CLIENT_ID:?}"
    );
}

// ---- T9: what crosses into the page is exactly these keys ------------------------------

#[test]
fn the_page_facing_shapes_carry_exactly_their_declared_keys() {
    let keys = |v: Value| {
        let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
        k.sort();
        k
    };
    let begin = DeviceBegin {
        user_code: USER_CODE.into(),
        verification_uri: "https://github.com/login/device".into(),
        expires_in: 900,
        interval: 5,
        browser_opened: true,
    };
    assert_eq!(
        keys(serde_json::to_value(begin).unwrap()),
        [
            "browserOpened",
            "expiresIn",
            "interval",
            "userCode",
            "verificationUri"
        ]
    );
    let connected = Connected {
        login: LOGIN.into(),
        user_id: None,
        saved: SavedSignIn::Remembered,
        saved_data_kept: false,
    };
    assert_eq!(
        keys(serde_json::to_value(connected).unwrap()),
        ["login", "saved", "userId"]
    );
    let status = SessionStatus {
        connected: true,
        login: Some(LOGIN.into()),
        user_id: None,
        saved: SavedSignIn::Remembered,
        saved_data_kept: false,
    };
    assert_eq!(
        keys(serde_json::to_value(status).unwrap()),
        ["connected", "login", "saved", "userId"]
    );
}

fn files_under(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_under(&path));
        } else {
            found.push(path);
        }
    }
    found
}

// A GitHub token reaches the secure store and GitHub and nothing else: not a value the page
// receives, not a log line from any thread, not an ordinary file. The log observer is
// process-wide, so it runs in a re-executed child that owns the one open capture; the parent
// only proves the child ran and passed.
#[tokio::test]
async fn github_tokens_reach_only_the_secure_store_and_github() {
    if std::env::var_os("FLOWGAUGE_2324_LOG_CHILD").is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "github::sign_in::tests::github_tokens_reach_only_the_secure_store_and_github",
                "--nocapture",
            ])
            .env("FLOWGAUGE_2324_LOG_CHILD", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "isolated token log observer failed:\n{stdout}\n{stderr}"
        );
        assert!(
            stdout.lines().any(|line| line == "running 1 test"),
            "isolated token log observer must run exactly one test:\n{stdout}\n{stderr}"
        );
        assert!(
            stdout.lines().any(|line| line
                .starts_with("test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; ")),
            "isolated token log observer must pass exactly one test:\n{stdout}\n{stderr}"
        );
        return;
    }
    let capture = ProcessLogCapture::start();
    let data = TempDir::new("github-token-custody");
    let store = std::sync::Arc::new(FakeStore::default());
    let block = data.0.join("github-restore-blocked");
    // The restore block holds no bytes whenever it stands.
    let block_is_empty = || {
        assert!(
            std::fs::metadata(&block).map_or(true, |meta| meta.len() == 0),
            "the restore block carries bytes"
        );
    };
    let server = scripted_http_server(vec![
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(&store, &block, &server.base));
    park(&state, 1, Duration::from_secs(30));
    let mut page_values = Vec::new();
    let connected = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await
    .unwrap();
    assert_eq!(connected.login, LOGIN);
    page_values.push(serde_json::to_string(&connected).unwrap());
    let live = session_status_impl(&state);
    assert!(
        serde_json::to_value(&live).unwrap()["connected"] == true,
        "the sign-in is live while the tokens are watched"
    );
    page_values.push(serde_json::to_string(&live).unwrap());
    block_is_empty();

    // A restart trades the saved refresh token for a rotated pair; the restored session runs
    // the check and a Disconnect whose delete fails, and the next start clears the record.
    let rotated = scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        user_route(),
    ]);
    let (restored, restored_status) = restart(&store, &block, &rotated.base).await;
    assert!(
        restored_status["connected"] == true,
        "the restart restored the sign-in"
    );
    page_values.push(restored_status.to_string());
    block_is_empty();
    let checked = check_impl(&client(), &rotated.base, &restored)
        .await
        .unwrap();
    page_values.push(serde_json::to_string(&checked).unwrap());
    // Ten minutes from its end, the check renews the token first, saves the rotated record, then
    // asks who it belongs to.
    lock_field(&restored.cell)
        .current
        .as_mut()
        .unwrap()
        .expires_at = SystemTime::now() + Duration::from_secs(600);
    let renewed = check_impl(&client(), &rotated.base, &restored)
        .await
        .unwrap();
    page_values.push(serde_json::to_string(&renewed).unwrap());
    page_values.push(serde_json::to_string(&session_status_impl(&restored)).unwrap());
    block_is_empty();
    store.fail_delete.store(true, Ordering::SeqCst);
    page_values.push(serde_json::to_string(&disconnect_impl(&restored, Some(&data.0))).unwrap());
    let ended = session_status_impl(&restored);
    assert!(
        serde_json::to_value(&ended).unwrap()["connected"] == false,
        "Disconnect ended the sign-in"
    );
    page_values.push(serde_json::to_string(&ended).unwrap());
    block_is_empty();
    store.fail_delete.store(false, Ordering::SeqCst);
    let next_github = scripted_http_server(Vec::new());
    let (_, cleared_status) = restart(&store, &block, &next_github.base).await;
    page_values.push(cleared_status.to_string());
    block_is_empty();
    assert_eq!(
        server.raw_requests().len(),
        2,
        "the sign-in token answer and the sign-in reached the first scripted GitHub"
    );
    assert_eq!(
        rotated.request_lines(),
        [ACCESS, USER, USER, ACCESS, USER],
        "the refresh, the restored sign-in, the check, and the renewing check reached the second \
         scripted GitHub"
    );
    assert_eq!(
        store.save_texts(),
        [
            record(REFRESH),
            record(ROTATED_REFRESH),
            record(ROTATED_REFRESH)
        ],
        "the secure store received only the refresh token GitHub last issued"
    );

    let files: Vec<(std::path::PathBuf, String)> = files_under(&data.0)
        .into_iter()
        .map(|path| {
            let text = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
            (path, text)
        })
        .collect();
    let logs = capture.lines();
    for prefix in ["ghu_", "ghr_"] {
        for value in &page_values {
            assert!(
                !value.contains(prefix),
                "a page value carries {prefix}: {value}"
            );
        }
        for line in &logs {
            assert!(
                !line.contains(prefix),
                "a log line carries {prefix}: {line}"
            );
        }
        for (path, text) in &files {
            assert!(
                !text.contains(prefix),
                "{} carries {prefix}",
                path.display()
            );
        }
    }
}
