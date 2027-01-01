use super::*;
use crate::github::sign_in::{cancel_impl, device_wait_impl, disconnect_impl, session_status_impl};
use crate::github::test_support::{
    begin_against, cache_row, client, desktop_db_in, device_body, fetch_project, github_app_in,
    granted, persistence, project_answers, project_fixture, queued_http_server, record,
    remembered_session, request_body, restart, serve_in_order, token_body, usage_list_body,
    usage_list_entry, user_body, user_route, write_row, FakeStore, SteppedClock, ACCESS,
    ANSWER_ORDER, DEVICE, LOGIN, REFRESH, ROTATED_REFRESH, ROTATED_TOKEN, TOKEN, USER,
};
use crate::github::{begin_pull, settle_project_fetch, start_saved_data, usage_saved_impl};
use crate::test_support::{
    json_response, scripted_http_server, scripted_http_server_in_turn, ScriptedServer, TempDir,
    ThreadLogCapture,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use tauri::Manager;

// The name and value of each field of a recorded form request.
fn form(raw: &str) -> BTreeMap<String, String> {
    request_body(raw)
        .split('&')
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap();
            (name.to_string(), value.to_string())
        })
        .collect()
}

// GitHub answering a refresh with the rotated pair, then naming the account.
fn rotating_github() -> ScriptedServer {
    scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        user_route(),
    ])
}

fn block_in(dir: &TempDir) -> PathBuf {
    dir.0.join("github-restore-blocked")
}

// GitHub answering a device sign-in whose token answer carries REFRESH.
fn device_github() -> ScriptedServer {
    scripted_http_server(vec![
        (DEVICE.into(), json_response(200, &device_body(5))),
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ])
}

fn status_of(state: &GithubSession) -> Value {
    serde_json::to_value(session_status_impl(state)).unwrap()
}

#[tokio::test]
async fn a_verified_sign_in_is_restored_after_restart_with_no_device_code() {
    let dir = TempDir::new("github-restore");
    let block = block_in(&dir);
    let store = Arc::new(FakeStore::default());
    let signing_in = scripted_http_server(vec![
        (DEVICE.into(), json_response(200, &device_body(5))),
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    remembered_session(&signing_in, &store, &block).await;
    let device_poll = signing_in
        .raw_requests()
        .into_iter()
        .find(|raw| raw.starts_with(ACCESS))
        .unwrap();
    let client_id = form(&device_poll)["client_id"].clone();

    let github = rotating_github();
    let (_, status) = restart(&store, &block, &github.base).await;
    assert_eq!(github.request_lines(), [ACCESS, USER]);
    assert_eq!(
        form(&github.raw_requests()[0]),
        BTreeMap::from([
            ("client_id".to_string(), client_id),
            ("grant_type".to_string(), "refresh_token".to_string()),
            ("refresh_token".to_string(), REFRESH.to_string()),
        ])
    );
    assert_eq!(status["connected"], true);
    assert_eq!(status["login"], LOGIN);
    assert_eq!(status["userId"], "1");
    assert_eq!(status["saved"], "remembered");
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert!(!block.exists());
}

#[tokio::test]
async fn a_hostile_saved_record_is_removed_and_reported_unreadable() {
    let padded = format!("{}{}", record(REFRESH), " ".repeat(MAX_SECRET_BYTES));
    for (case, saved) in [
        ("invalid JSON", r#"{"version":1,"#.to_string()),
        (
            "unknown field",
            r#"{"version":1,"refresh":"ghr_R1","access":"ghu_A"}"#.to_string(),
        ),
        (
            "version 2",
            r#"{"version":2,"refresh":"ghr_R1"}"#.to_string(),
        ),
        (
            "refresh over 512 bytes",
            record(&format!("ghr_{}", "a".repeat(509))),
        ),
        (
            "control character",
            r#"{"version":1,"refresh":"ghr_\u0007R1"}"#.to_string(),
        ),
        ("more than MAX_SECRET_BYTES", padded),
    ] {
        let dir = TempDir::new("github-restore-hostile");
        let store = FakeStore::holding(&saved);
        let github = rotating_github();
        let (_, status) = restart(&store, &block_in(&dir), &github.base).await;
        assert_eq!(status["saved"], "unreadable", "{case}");
        assert_eq!(status["connected"], false, "{case}");
        assert!(github.request_lines().is_empty(), "{case}");
        assert_eq!(store.item_text(), None, "{case}");
    }
}

// The native store itself refuses a record over MAX_SECRET_BYTES (Corrupt), as it can refuse
// others (TooLarge): the record is as unreadable as one this code fails to decode, and goes the
// same way.
#[tokio::test]
async fn a_record_the_store_rejects_is_removed_and_reported_unreadable() {
    for (case, issue) in [
        ("corrupt", CredentialIssue::Corrupt),
        ("too large", CredentialIssue::TooLarge),
    ] {
        let dir = TempDir::new("github-restore-rejected");
        let block = block_in(&dir);
        let store = FakeStore::holding(&record(REFRESH));
        *lock_field(&store.reject_stored) = Some(issue);
        let github = rotating_github();
        let (_, status) = restart(&store, &block, &github.base).await;
        assert_eq!(
            json!({
                "saved": status["saved"],
                "connected": status["connected"],
                "requests": github.request_lines(),
                "stored": store.item_text(),
                "block": block.exists(),
            }),
            json!({
                "saved": "unreadable",
                "connected": false,
                "requests": [],
                "stored": null,
                "block": false,
            }),
            "{case}"
        );
    }
}

#[tokio::test]
async fn a_refused_saved_sign_in_is_removed_and_reported_ended() {
    let refused = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(400, &json!({ "error": "bad_refresh_token" })),
    )]);
    let revoked = scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        (
            USER.into(),
            json_response(401, &json!({ "message": "Bad credentials" })),
        ),
    ]);
    for (case, github) in [("bad_refresh_token", refused), ("/user 401", revoked)] {
        let dir = TempDir::new("github-restore-ended");
        let store = FakeStore::holding(&record(REFRESH));
        let (_, status) = restart(&store, &block_in(&dir), &github.base).await;
        assert_eq!(status["saved"], "ended", "{case}");
        assert_eq!(status["connected"], false, "{case}");
        assert_eq!(store.item_text(), None, "{case}");
    }
}

#[tokio::test]
async fn an_unreachable_github_keeps_the_saved_sign_in_and_reports_unchecked() {
    let dropped = scripted_http_server(vec![(ACCESS.into(), String::new())]);
    let unavailable = scripted_http_server(vec![(ACCESS.into(), json_response(503, &json!({})))]);
    for (case, base) in [
        ("dropped connection", dropped.base.clone()),
        ("refresh 503", unavailable.base.clone()),
    ] {
        let dir = TempDir::new("github-restore-unchecked");
        let store = FakeStore::holding(&record(REFRESH));
        let (_, status) = restart(&store, &block_in(&dir), &base).await;
        assert_eq!(status["saved"], "unchecked", "{case}");
        assert_eq!(status["connected"], false, "{case}");
        assert_eq!(store.item_text(), Some(record(REFRESH)), "{case}");
    }

    let unconfirmed = scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        (USER.into(), json_response(503, &json!({}))),
    ]);
    let dir = TempDir::new("github-restore-unchecked");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let (_, status) = restart(&store, &block, &unconfirmed.base).await;
    assert_eq!(status["saved"], "unchecked");
    assert_eq!(status["connected"], false);
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert!(!block.exists());
}

// Mutations: omit the clear; return before the store write when the clear fails; leave the flag
// false in `SessionStatus`.
#[tokio::test]
async fn a_restore_clears_another_login_and_survives_a_busy_database() {
    for busy in [false, true] {
        let tmp = TempDir::new("github-restore-rows");
        let path = desktop_db_in(&tmp);
        let app = github_app_in(&tmp.0);
        start_saved_data(app.handle());
        let list = usage_list_body("hubot", json!({ "R_USAGE": usage_list_entry() }));
        write_row(&path, "usage_list", &list);
        let saved = cache_row(&path, "usage_list");

        let state = app.state::<GithubSession>();
        let store = FakeStore::holding(&record(REFRESH));
        let block = block_in(&tmp);
        let github = rotating_github();
        *lock_field(&state.persistence) = Some(persistence(&store, &block, &github.base));
        let holder = busy.then(|| {
            let holder = Connection::open(&path).unwrap();
            holder.execute_batch("BEGIN IMMEDIATE").unwrap();
            holder
        });
        let capture = ThreadLogCapture::start();
        restore_once(&client(), &github.base, &state).await;
        let status = status_of(&state);
        drop(holder);

        if !busy {
            assert!(
                cache_row(&path, "usage_list").is_none(),
                "a restore clears another login's row"
            );
            assert_eq!(status["connected"], true, "{status}");
            assert_eq!(status.get("savedDataKept"), None, "{status}");
            continue;
        }
        assert_eq!(status["connected"], true, "{status}");
        assert_eq!(status["saved"], "remembered", "{status}");
        assert_eq!(status["savedDataKept"], true, "{status}");
        assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
        let clears: Vec<String> = capture
            .lines()
            .into_iter()
            .filter(|line| line.starts_with("github saved data:"))
            .collect();
        assert_eq!(clears, ["github saved data: clear=busy"]);
        assert!(
            cache_row(&path, "usage_list") == saved,
            "the row the restore could not clear is still there"
        );
        let shown = usage_saved_impl(&state, Some(&path), "octocat/usage-demo").unwrap();
        assert_eq!(serde_json::to_value(shown).unwrap(), Value::Null);
    }
}

// The restore's refresh meets a 503 page, which does not read as JSON, so the saved sign-in stays
// unchecked; a retry asks again and restores it.
#[tokio::test]
async fn an_unreachable_saved_github_sign_in_is_restored_by_a_retry() {
    let dir = TempDir::new("github-restore-retry");
    let store = FakeStore::holding(&record(REFRESH));
    let github = scripted_http_server_in_turn(vec![
        (
            ACCESS.into(),
            vec![
                "HTTP/1.1 503 Scripted\r\nContent-Type: text/html\r\nContent-Length: 16\r\nConnection: close\r\n\r\n<html>503</html>"
                    .to_string(),
                json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
            ],
        ),
        (USER.into(), vec![json_response(200, &user_body())]),
    ]);
    let (state, status) = restart(&store, &block_in(&dir), &github.base).await;
    assert_eq!(status["saved"], "unchecked");
    assert!(retry_restore(&client(), &github.base, &state).await);
    let status = status_of(&state);
    assert_eq!(status["connected"], true);
    assert_eq!(status["login"], LOGIN);
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert_eq!(github.request_lines(), [ACCESS, ACCESS, USER]);
}

#[tokio::test]
async fn a_github_disconnect_before_or_during_a_retry_wins() {
    // Before: Disconnect forgets the sign-in, so the retry asks GitHub nothing.
    let dir = TempDir::new("github-retry-disconnect");
    let store = FakeStore::holding(&record(REFRESH));
    let github = scripted_http_server(vec![(ACCESS.into(), json_response(503, &json!({})))]);
    let (state, status) = restart(&store, &block_in(&dir), &github.base).await;
    assert_eq!(status["saved"], "unchecked");
    disconnect_impl(&state, Some(&dir.0));
    assert!(!retry_restore(&client(), &github.base, &state).await);
    assert_eq!(github.request_lines(), [ACCESS]);
    assert_eq!(status_of(&state)["connected"], false);

    // During: Disconnect lands while the retry waits for GitHub to name the account.
    let dir = TempDir::new("github-retry-disconnect");
    let store = FakeStore::holding(&record(REFRESH));
    let github = serve_in_order(
        vec![
            json_response(503, &json!({})),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
            json_response(200, &user_body()),
        ],
        Some(2),
    );
    let (state, status) = restart(&store, &block_in(&dir), &github.base).await;
    assert_eq!(status["saved"], "unchecked");
    let state = Arc::new(state);
    let retrying = tokio::spawn({
        let (state, base) = (state.clone(), github.base.clone());
        async move { retry_restore(&client(), &base, &state).await }
    });
    github.wait_received().await;
    disconnect_impl(&state, Some(&dir.0));
    github.release();
    retrying.await.unwrap();
    assert_eq!(status_of(&state)["connected"], false);
    assert_eq!(store.item_text(), None);
}

#[tokio::test]
async fn a_retry_never_rechecks_a_github_sign_in_github_ended_or_refused() {
    let refused = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(400, &json!({ "error": "bad_refresh_token" })),
    )]);
    let revoked = scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        (
            USER.into(),
            json_response(401, &json!({ "message": "Bad credentials" })),
        ),
    ]);
    for (case, github) in [("bad_refresh_token", refused), ("/user 401", revoked)] {
        let dir = TempDir::new("github-retry-ended");
        let store = FakeStore::holding(&record(REFRESH));
        let (state, status) = restart(&store, &block_in(&dir), &github.base).await;
        assert_eq!(status["saved"], "ended", "{case}");
        assert_eq!(store.item_text(), None, "{case}");
        let asked = github.request_lines();
        assert!(
            !retry_restore(&client(), &github.base, &state).await,
            "{case}"
        );
        assert_eq!(github.request_lines(), asked, "{case}");
        assert_eq!(status_of(&state)["saved"], "ended", "{case}");
    }

    // GitHub answered the account read with a 403 whose body is cut off: the read fails, but the
    // answer was a refusal, so the unchecked sign-in is not retried.
    let github = scripted_http_server(vec![
        (
            ACCESS.into(),
            json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH)),
        ),
        (
            USER.into(),
            "HTTP/1.1 403 Scripted\r\nContent-Type: application/json\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"message\""
                .to_string(),
        ),
    ]);
    let dir = TempDir::new("github-retry-refused");
    let store = FakeStore::holding(&record(REFRESH));
    let (state, status) = restart(&store, &block_in(&dir), &github.base).await;
    assert_eq!(status["saved"], "unchecked");
    assert!(!retry_restore(&client(), &github.base, &state).await);
    assert_eq!(github.request_lines(), [ACCESS, USER]);
}

#[tokio::test]
async fn a_failed_save_keeps_the_session_and_reports_not_saved() {
    for case in ["save error", "readback of other bytes"] {
        let dir = TempDir::new("github-restore-not-saved");
        let store = FakeStore::holding(&record(REFRESH));
        let failing = match case {
            "save error" => &store.fail_save,
            _ => &store.readback_other,
        };
        failing.store(true, Ordering::SeqCst);
        let github = rotating_github();
        let (_, status) = restart(&store, &block_in(&dir), &github.base).await;
        assert_eq!(status["connected"], true, "{case}");
        assert_eq!(status["saved"], "not-saved", "{case}");
        assert_eq!(store.item_text(), None, "{case}");
    }

    // The restore block cannot be made under a regular file, so nothing is written and the
    // earlier record is retired.
    let dir = TempDir::new("github-restore-not-saved");
    let file = dir.0.join("regular-file");
    std::fs::write(&file, b"").unwrap();
    let store = FakeStore::holding(&record(REFRESH));
    let github = scripted_http_server(vec![
        (DEVICE.into(), json_response(200, &device_body(5))),
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(
        &store,
        &file.join("github-restore-blocked"),
        &github.base,
    ));
    begin_against(&github, &state).await.unwrap();
    let connected = device_wait_impl(
        &client(),
        &github.base,
        &github.base,
        &state,
        &SteppedClock::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        serde_json::to_value(connected).unwrap()["saved"],
        "not-saved"
    );
    let status = serde_json::to_value(session_status_impl(&state)).unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(status["saved"], "not-saved");
    assert!(store.save_texts().is_empty());
    assert_eq!(store.item_text(), None);
}

#[tokio::test]
async fn a_store_that_does_not_answer_reports_unconfirmed_then_settles() {
    let dir = TempDir::new("github-restore-unconfirmed");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let release = store.hold_save();
    let github = rotating_github();
    let restarting = tokio::spawn({
        let (store, block, base) = (store.clone(), block.clone(), github.base.clone());
        async move { restart(&store, &block, &base).await }
    });
    tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
        .await
        .expect("the save worker never reached the store");
    tokio::time::pause();
    let (state, status) = restarting.await.unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(status["saved"], "unconfirmed");
    assert!(block.exists());

    release.send(()).unwrap();
    // The worker holds the gate until its verdict is written.
    let configured = lock_field(&state.persistence).clone().unwrap();
    drop(lock_field(&configured.gate));
    let status = serde_json::to_value(session_status_impl(&state)).unwrap();
    assert_eq!(status["saved"], "remembered");
    assert!(!block.exists());
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
}

// The test holds the store gate across one poll of the hold, which is the state it observes.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn credential_writes_hold_waits_for_a_held_save() {
    let dir = TempDir::new("github-hold-save");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let release = store.hold_save();
    let github = rotating_github();
    let restarting = tokio::spawn({
        let (store, block, base) = (store.clone(), block.clone(), github.base.clone());
        async move { restart(&store, &block, &base).await }
    });
    tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
        .await
        .expect("the save worker never reached the store");
    tokio::time::pause();
    let (state, _) = restarting.await.unwrap();
    let limit = Duration::from_secs(120);

    let mut hold = Box::pin(state.with_credential_writes_held(limit, || store.item_text()));
    assert!(futures_util::poll!(&mut hold).is_pending());
    release.send(()).unwrap();
    // The worker holds the gate until its verdict is written.
    let configured = lock_field(&state.persistence).clone().unwrap();
    drop(lock_field(&configured.gate));
    assert_eq!(hold.await, Some(Some(record(ROTATED_REFRESH))));

    let gate = lock_field(&configured.gate);
    let mut hold = Box::pin(state.with_credential_writes_held(limit, || ()));
    assert!(futures_util::poll!(&mut hold).is_pending());
    drop(gate);
    assert_eq!(hold.await, Some(()));
}

#[tokio::test]
async fn credential_writes_hold_gives_up_unless_the_save_completed() {
    let dir = TempDir::new("github-hold-queued");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let github = rotating_github();
    let (remembered, status) = restart(&store, &block, &github.base).await;
    assert_eq!(status["saved"], "remembered");

    let failed_dir = TempDir::new("github-hold-not-saved");
    let failed_store = FakeStore::holding(&record(REFRESH));
    failed_store.fail_save.store(true, Ordering::SeqCst);
    let failed_github = rotating_github();
    let (not_saved, status) =
        restart(&failed_store, &block_in(&failed_dir), &failed_github.base).await;
    assert_eq!(status["saved"], "not-saved");
    assert!(!block_in(&failed_dir).exists());

    tokio::time::pause();
    let limit = Duration::from_secs(120);
    // A save raises the block before its worker is queued behind the gate.
    let file = establish_restore_block(&block).unwrap();
    let mut ran = false;
    assert_eq!(
        remembered
            .with_credential_writes_held(limit, || ran = true)
            .await,
        None
    );
    assert!(!ran);
    clear_restore_block(&block, file).unwrap();
    assert_eq!(
        remembered.with_credential_writes_held(limit, || ()).await,
        Some(())
    );

    // The failed save's fallback delete cleared the block, but nothing was remembered.
    let mut ran = false;
    assert_eq!(
        not_saved
            .with_credential_writes_held(limit, || ran = true)
            .await,
        None
    );
    assert!(!ran);
}

#[tokio::test]
async fn credential_writes_hold_waits_for_the_startup_restore() {
    let dir = TempDir::new("github-hold-restore");
    let store = FakeStore::holding(&record(REFRESH));
    let github = rotating_github();
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(&store, &block_in(&dir), &github.base));

    let mut hold = Box::pin(state.with_credential_writes_held(Duration::from_secs(120), || ()));
    assert!(futures_util::poll!(&mut hold).is_pending());
    restore_once(&client(), &github.base, &state).await;
    assert_eq!(hold.await, Some(()));
}

#[tokio::test]
async fn disconnect_removes_the_saved_sign_in_and_the_next_start_asks_again() {
    let dir = TempDir::new("github-forget");
    let block = block_in(&dir);
    let store = Arc::new(FakeStore::default());
    let state = remembered_session(&device_github(), &store, &block).await;
    disconnect_impl(&state, Some(&dir.0));
    assert_eq!(
        json!({
            "saved": status_of(&state)["saved"],
            "stored": store.item_text(),
            "block": block.exists(),
        }),
        json!({ "saved": "forgotten", "stored": null, "block": false })
    );

    let github = rotating_github();
    let (_, status) = restart(&store, &block, &github.base).await;
    assert_eq!(
        json!({
            "requests": github.request_lines(),
            "connected": status["connected"],
            "saved": status["saved"],
        }),
        json!({ "requests": [], "connected": false, "saved": "none" })
    );
}

// Each case runs whole and is compared at the end, so one run shows every case that fails.
#[tokio::test]
async fn a_disconnect_that_cannot_confirm_removal_never_restores() {
    let mut rows: Vec<(&str, Value, Value)> = Vec::new();

    // (i) The delete fails: the block stands, and each start retries the delete instead of
    // restoring.
    let dir = TempDir::new("github-forget-pending");
    let block = block_in(&dir);
    let store = Arc::new(FakeStore::default());
    let state = remembered_session(&device_github(), &store, &block).await;
    store.fail_delete.store(true, Ordering::SeqCst);
    disconnect_impl(&state, Some(&dir.0));
    let disconnected = json!({
        "saved": status_of(&state)["saved"],
        "block": block.exists(),
        "stored": store.item_text(),
    });
    let github = rotating_github();
    let (_, status) = restart(&store, &block, &github.base).await;
    let blocked_start = json!({
        "requests": github.request_lines(),
        "connected": status["connected"],
        "saved": status["saved"],
    });
    store.fail_delete.store(false, Ordering::SeqCst);
    let github = rotating_github();
    let (_, status) = restart(&store, &block, &github.base).await;
    let clearing_start = json!({
        "requests": github.request_lines(),
        "stored": store.item_text(),
        "block": block.exists(),
        "saved": status["saved"],
    });
    rows.push((
        "(i) delete fails",
        json!([disconnected, blocked_start, clearing_start]),
        json!([
            { "saved": "forget-pending", "block": true, "stored": record(REFRESH) },
            { "requests": [], "connected": false, "saved": "forget-pending" },
            { "requests": [], "stored": null, "block": false, "saved": "forgotten" },
        ]),
    ));

    // (ii) The delete reports success but the record is still read back.
    let dir = TempDir::new("github-forget-pending");
    let block = block_in(&dir);
    let store = Arc::new(FakeStore::default());
    let state = remembered_session(&device_github(), &store, &block).await;
    store.delete_keeps.store(true, Ordering::SeqCst);
    disconnect_impl(&state, Some(&dir.0));
    let disconnected = json!({
        "saved": status_of(&state)["saved"],
        "block": block.exists(),
    });
    let github = rotating_github();
    let (_, status) = restart(&store, &block, &github.base).await;
    let blocked_start = json!({
        "requests": github.request_lines(),
        "saved": status["saved"],
    });
    rows.push((
        "(ii) delete kept the record",
        json!([disconnected, blocked_start]),
        json!([
            { "saved": "forget-pending", "block": true },
            { "requests": [], "saved": "forget-pending" },
        ]),
    ));

    // (iii) The block cannot be made, because its folder became a regular file after the
    // sign-in, and the delete fails.
    let dir = TempDir::new("github-forget-failed");
    let folder = dir.0.join("protected");
    std::fs::create_dir(&folder).unwrap();
    let store = Arc::new(FakeStore::default());
    let state = remembered_session(
        &device_github(),
        &store,
        &folder.join("github-restore-blocked"),
    )
    .await;
    std::fs::remove_dir(&folder).unwrap();
    std::fs::write(&folder, b"").unwrap();
    store.fail_delete.store(true, Ordering::SeqCst);
    let deletes = store.deletes.load(Ordering::SeqCst);
    disconnect_impl(&state, Some(&dir.0));
    rows.push((
        "(iii) block and delete fail",
        json!({
            "saved": status_of(&state)["saved"],
            "deletes": store.deletes.load(Ordering::SeqCst) - deletes,
        }),
        json!({ "saved": "forget-failed", "deletes": 1 }),
    ));

    // (iv) A stored record behind a block path whose state cannot be read.
    let dir = TempDir::new("github-forget-unreadable-block");
    let file = dir.0.join("regular-file");
    std::fs::write(&file, b"").unwrap();
    let store = FakeStore::holding(&record(REFRESH));
    let github = rotating_github();
    let (_, status) = restart(&store, &file.join("github-restore-blocked"), &github.base).await;
    rows.push((
        "(iv) block state unreadable",
        json!({
            "requests": github.request_lines(),
            "stored": store.item_text(),
            "saved": status["saved"],
        }),
        json!({ "requests": [], "stored": record(REFRESH), "saved": "unavailable" }),
    ));

    let failed: Vec<_> = rows.iter().filter(|(_, seen, want)| seen != want).collect();
    assert!(failed.is_empty(), "case, seen, wanted: {failed:#?}");
}

// A signed-in session whose saved record holds REFRESH and whose access token ends at
// `expires_at`, renewing against `refresh_base`.
fn held_session(
    store: &Arc<FakeStore>,
    block: &Path,
    refresh_base: &str,
    expires_at: SystemTime,
) -> GithubSession {
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(store, block, refresh_base));
    let mut cell = lock_field(&state.cell);
    cell.current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at,
        refresh: REFRESH.into(),
    });
    cell.saved = SavedSignIn::Remembered;
    drop(cell);
    state
}

fn ten_minutes_left() -> SystemTime {
    SystemTime::now() + Duration::from_secs(600)
}

// The held session's access token, refresh token and login.
fn held(state: &GithubSession) -> Option<(String, String, String)> {
    lock_field(&state.cell)
        .current
        .as_ref()
        .map(|s| (s.token.clone(), s.refresh.clone(), s.login.clone()))
}

fn kept(token: &str, refresh: &str) -> Option<(String, String, String)> {
    Some((token.into(), refresh.into(), LOGIN.into()))
}

#[tokio::test]
async fn an_expiring_token_is_renewed_with_no_device_code() {
    let dir = TempDir::new("github-renew");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let fixture = project_fixture();
    let mut answers = vec![json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH))];
    answers.extend(project_answers(&fixture, |_, _| {}));
    let github = serve_in_order(answers, None);
    let state = Arc::new(held_session(
        &store,
        &block,
        &github.base,
        ten_minutes_left(),
    ));
    let epoch = lock_field(&state.cell).epoch;
    let release = store.hold_save();
    let reading = tokio::spawn({
        let (state, base) = (state.clone(), github.base.clone());
        async move { fetch_project(&base, &state).await.0 }
    });
    tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
        .await
        .expect("the renewal never reached the store");
    assert_eq!(
        held(&state),
        kept(TOKEN, REFRESH),
        "the renewed token waits for its record to be saved"
    );
    let sent = github.raw_requests();
    assert!(
        sent.len() == 1 && sent[0].starts_with(ACCESS),
        "only the refresh has been sent: {sent:?}"
    );
    release.send(()).unwrap();
    let read = tokio::time::timeout(Duration::from_secs(10), reading)
        .await
        .expect("the read never finished")
        .unwrap();
    assert!(read.is_ok(), "{:?}", read.err());

    let requests = github.raw_requests();
    assert!(requests[0].starts_with(ACCESS));
    assert_eq!(requests.len(), 1 + ANSWER_ORDER.len());
    assert!(
        requests[1..]
            .iter()
            .all(|raw| raw.contains(&format!("Bearer {ROTATED_TOKEN}"))),
        "every read request spends the renewed token"
    );
    assert_eq!(held(&state), kept(ROTATED_TOKEN, ROTATED_REFRESH));
    assert_eq!(lock_field(&state.cell).epoch, epoch);
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert_eq!(status_of(&state)["saved"], "remembered");
    assert!(!block.exists());
}

#[tokio::test]
async fn concurrent_reads_renew_once() {
    let dir = TempDir::new("github-renew-once");
    let store = FakeStore::holding(&record(REFRESH));
    let github = rotating_github();
    let state = held_session(&store, &block_in(&dir), &github.base, ten_minutes_left());
    let client = client();
    let (first, second) = tokio::join!(
        begin_pull(&client, &github.base, &state, &|_| {}),
        begin_pull(&client, &github.base, &state, &|_| {}),
    );
    assert_eq!(
        github.request_lines(),
        [ACCESS],
        "one refresh for both reads"
    );
    assert_eq!(
        [first.unwrap().token, second.unwrap().token],
        [ROTATED_TOKEN, ROTATED_TOKEN],
        "neither read spends the token the renewal spent"
    );
}

#[tokio::test]
async fn a_read_on_a_renewed_away_token_ends_superseded() {
    let dir = TempDir::new("github-renew-superseded");
    let store = FakeStore::holding(&record(REFRESH));
    let renewing = rotating_github();
    let state = Arc::new(held_session(
        &store,
        &block_in(&dir),
        &renewing.base,
        SystemTime::now() + Duration::from_secs(3600),
    ));
    let epoch = lock_field(&state.cell).epoch;
    let refusing = serve_in_order(
        vec![json_response(401, &json!({ "message": "Bad credentials" }))],
        Some(0),
    );
    let reading = tokio::spawn({
        let (state, base) = (state.clone(), refusing.base.clone());
        async move { fetch_project(&base, &state).await.0 }
    });
    refusing.wait_received().await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = ten_minutes_left();
    renew_if_due(&client(), &state).await.unwrap();
    refusing.release();
    let read = tokio::time::timeout(Duration::from_secs(10), reading)
        .await
        .expect("the read never finished")
        .unwrap();
    assert_eq!(read.err(), Some(GithubFailure::Superseded));
    // The guard and the settlement take the lock apart, so a renewal on another thread can land
    // between them: a 401 for the spent token settled after it still leaves the renewed one.
    assert_eq!(
        settle_project_fetch::<()>(&state, epoch, TOKEN, Err(GithubFailure::AuthRevoked)).err(),
        Some(GithubFailure::Superseded)
    );
    assert_eq!(held(&state), kept(ROTATED_TOKEN, ROTATED_REFRESH));
    assert_eq!(lock_field(&state.cell).epoch, epoch);
    assert_eq!(renewing.request_lines(), [ACCESS]);
}

// GitHub stops honouring the old access token the moment it grants the renewal, while the
// renewed token still waits for its record to be saved: a read refused in that window must not
// end the sign-in the renewal is about to complete.
#[tokio::test]
async fn a_read_refused_while_its_token_is_renewed_away_leaves_the_sign_in() {
    let dir = TempDir::new("github-renew-held-save");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let renewing = rotating_github();
    let state = Arc::new(held_session(
        &store,
        &block,
        &renewing.base,
        SystemTime::now() + Duration::from_secs(3600),
    ));
    let epoch = lock_field(&state.cell).epoch;
    let refusing = serve_in_order(
        vec![json_response(401, &json!({ "message": "Bad credentials" }))],
        Some(0),
    );
    let reading = tokio::spawn({
        let (state, base) = (state.clone(), refusing.base.clone());
        async move { fetch_project(&base, &state).await.0 }
    });
    refusing.wait_received().await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = ten_minutes_left();
    let release = store.hold_save();
    let renewing_now = tokio::spawn({
        let state = state.clone();
        async move { renew_if_due(&client(), &state).await }
    });
    tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
        .await
        .expect("the renewal never reached the store");
    assert_eq!(
        held(&state),
        kept(TOKEN, REFRESH),
        "the renewed token waits for its record to be saved"
    );
    refusing.release();
    let read = tokio::time::timeout(Duration::from_secs(10), reading)
        .await
        .expect("the refused read never finished")
        .unwrap();
    assert_eq!(read.err(), Some(GithubFailure::Superseded));
    release.send(()).unwrap();
    let renewed = tokio::time::timeout(Duration::from_secs(10), renewing_now)
        .await
        .expect("the renewal never finished")
        .unwrap();
    assert_eq!(renewed, Ok(()));
    assert_eq!(held(&state), kept(ROTATED_TOKEN, ROTATED_REFRESH));
    assert_eq!(lock_field(&state.cell).epoch, epoch);
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert_eq!(status_of(&state)["saved"], "remembered");
}

// GitHub can stop honouring the old access token as soon as it processes the refresh, before its
// grant reaches the renewal: a read refused in that window must not end the sign-in, because the
// stored refresh token is already spent and only the grant still in flight carries its successor.
#[tokio::test]
async fn a_read_refused_while_the_renewal_grant_is_outstanding_leaves_the_sign_in() {
    let dir = TempDir::new("github-renew-held-grant");
    let block = block_in(&dir);
    let store = FakeStore::holding(&record(REFRESH));
    let renewing = serve_in_order(
        vec![json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH))],
        Some(0),
    );
    let state = Arc::new(held_session(
        &store,
        &block,
        &renewing.base,
        SystemTime::now() + Duration::from_secs(3600),
    ));
    let refusing = serve_in_order(
        vec![json_response(401, &json!({ "message": "Bad credentials" }))],
        Some(0),
    );
    let reading = tokio::spawn({
        let (state, base) = (state.clone(), refusing.base.clone());
        async move { fetch_project(&base, &state).await.0 }
    });
    refusing.wait_received().await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = ten_minutes_left();
    let renewing_now = tokio::spawn({
        let state = state.clone();
        async move { renew_if_due(&client(), &state).await }
    });
    renewing.wait_received().await;
    refusing.release();
    let read = tokio::time::timeout(Duration::from_secs(10), reading)
        .await
        .expect("the refused read never finished")
        .unwrap();
    assert_eq!(read.err(), Some(GithubFailure::Superseded));
    renewing.release();
    let renewed = tokio::time::timeout(Duration::from_secs(10), renewing_now)
        .await
        .expect("the renewal never finished")
        .unwrap();
    assert_eq!(
        (renewed, held(&state)),
        (Ok(()), kept(ROTATED_TOKEN, ROTATED_REFRESH))
    );
    assert_eq!(store.item_text(), Some(record(ROTATED_REFRESH)));
    assert_eq!(status_of(&state)["saved"], "remembered");
}

// A Cancel pressed while the approved sign-in's record is being saved leaves what a Cancel before
// the approval leaves: no sign-in held, no record kept, no block standing, however many times it
// is pressed.
#[tokio::test]
async fn a_cancel_while_the_approved_save_is_held_leaves_no_sign_in_and_no_record() {
    for (case, cancels) in [("one Cancel", 1), ("Cancel pressed twice", 2)] {
        let dir = TempDir::new("github-cancel-held-save");
        let block = block_in(&dir);
        let store = Arc::new(FakeStore::default());
        let github = device_github();
        let state = Arc::new(GithubSession::default());
        *lock_field(&state.persistence) = Some(persistence(&store, &block, &github.base));
        begin_against(&github, &state).await.unwrap();
        let release = store.hold_save();
        let waiting = tokio::spawn({
            let (state, base) = (state.clone(), github.base.clone());
            async move {
                device_wait_impl(&client(), &base, &base, &state, &SteppedClock::new())
                    .await
                    .err()
            }
        });
        tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
            .await
            .expect("the approved sign-in never reached the store");
        for _ in 0..cancels {
            cancel_impl(&state);
        }
        release.send(()).unwrap();
        let waited = tokio::time::timeout(Duration::from_secs(10), waiting)
            .await
            .expect("the device wait never finished")
            .unwrap();
        assert_eq!(waited, Some(GithubFailure::Cancelled), "{case}");
        assert_eq!(
            json!({
                "held": held(&state),
                "stored": store.item_text(),
                "block": block.exists(),
                "saved": status_of(&state)["saved"],
            }),
            json!({ "held": null, "stored": null, "block": false, "saved": "forgotten" }),
            "{case}"
        );
    }
}

// Two saves of one sign-in overlap under one restore block: the approved sign-in's save and the
// renewal's that follows it. Only the newer save's outcome may lift the block, and an older save
// that reaches the store after the newer one has verified writes nothing, because GitHub has spent
// the refresh token it holds. Each case runs whole and is compared at the end, so one run shows
// every case that fails.
#[tokio::test]
async fn the_newer_of_two_overlapping_saves_decides_what_the_next_start_restores() {
    let mut rows: Vec<(&str, Value, Value)> = Vec::new();

    // The device sign-in's save is held in the store while the renewal raises the block for its
    // own save and queues behind it; each is then released with its own failures switched on.
    let partly_failed = json!({
        "settled": { "block": true, "stored": record("ghr_other") },
        "next": { "requests": [], "connected": false, "saved": "forgotten" },
    });
    let both_saved = json!({
        "settled": { "block": false, "stored": record(ROTATED_REFRESH) },
        "next": { "requests": [ACCESS, USER], "connected": true, "saved": "remembered" },
    });
    for (case, older_fails, newer_fails, wanted) in [
        (
            "newer save partly fails",
            false,
            true,
            partly_failed.clone(),
        ),
        ("newer save succeeds", false, false, both_saved),
        ("both saves fail", true, true, partly_failed),
    ] {
        let dir = TempDir::new("github-overlapping-saves");
        let block = block_in(&dir);
        let store = Arc::new(FakeStore::default());
        let github = device_github();
        let renewing = rotating_github();
        let configured = persistence(&store, &block, &renewing.base);
        let state = Arc::new(GithubSession::default());
        *lock_field(&state.persistence) = Some(configured.clone());
        begin_against(&github, &state).await.unwrap();
        let release_older = store.hold_save();
        let installing = tokio::spawn({
            let (state, base) = (state.clone(), github.base.clone());
            async move { device_wait_impl(&client(), &base, &base, &state, &SteppedClock::new()).await }
        });
        tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
            .await
            .expect("the approved sign-in never reached the store");
        {
            let mut cell = lock_field(&state.cell);
            cell.current.as_mut().unwrap().expires_at = ten_minutes_left();
            // The marker the renewal replaces with unconfirmed in the hold that raises its block.
            cell.saved = SavedSignIn::Remembered;
        }
        let release_newer = store.hold_save();
        let renewing_now = tokio::spawn({
            let state = state.clone();
            async move { renew_if_due(&client(), &state).await }
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            while lock_field(&state.cell).saved != SavedSignIn::Unconfirmed {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the renewal never raised the block for its save");
        store.fail_save.store(older_fails, Ordering::SeqCst);
        release_older.send(()).unwrap();
        // The renewal's save is parked on its own hold, before it reads any switch.
        tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
            .await
            .expect("the renewal never reached the store");
        store.fail_save.store(false, Ordering::SeqCst);
        store.readback_other.store(newer_fails, Ordering::SeqCst);
        store.fail_delete.store(newer_fails, Ordering::SeqCst);
        release_newer.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(10), installing)
            .await
            .expect("the device sign-in never finished")
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), renewing_now)
            .await
            .expect("the renewal never finished")
            .unwrap()
            .unwrap();
        // The worker holds the gate until its verdict is written.
        drop(lock_field(&configured.gate));
        let settled = json!({ "block": block.exists(), "stored": store.item_text() });

        store.readback_other.store(false, Ordering::SeqCst);
        store.fail_delete.store(false, Ordering::SeqCst);
        let next_github = rotating_github();
        let (_, status) = restart(&store, &block, &next_github.base).await;
        let next = json!({
            "requests": next_github.request_lines(),
            "connected": status["connected"],
            "saved": status["saved"],
        });
        rows.push((case, json!({ "settled": settled, "next": next }), wanted));
    }

    // The older save's worker loses the store gate to the newer one and reaches the store only
    // after the newer save has verified.
    let dir = TempDir::new("github-overlapping-saves");
    let block = block_in(&dir);
    let store = Arc::new(FakeStore::default());
    let renewing = rotating_github();
    let configured = persistence(&store, &block, &renewing.base);
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(configured.clone());
    // Left unsettled: a worker that has not taken the gate has run none of its checks.
    let older = {
        let mut cell = lock_field(&state.cell);
        let mine = cell.epoch;
        let session = Session {
            token: TOKEN.into(),
            login: LOGIN.into(),
            user_id: None,
            expires_at: ten_minutes_left(),
            refresh: REFRESH.into(),
        };
        install_in(&mut cell, Some(configured.clone()), None, mine, session)
            .unwrap()
            .unwrap()
    };
    renew_if_due(&client(), &state).await.unwrap();
    let renewed = json!({ "block": block.exists(), "stored": store.item_text() });
    settle(&state, older).await;
    drop(lock_field(&configured.gate));
    let settled = json!({ "block": block.exists(), "stored": store.item_text() });
    let next_github = rotating_github();
    let (_, status) = restart(&store, &block, &next_github.base).await;
    let next = json!({
        "requests": next_github.request_lines(),
        "refresh": next_github
            .raw_requests()
            .first()
            .and_then(|raw| form(raw).get("refresh_token").cloned()),
        "connected": status["connected"],
        "saved": status["saved"],
    });
    rows.push((
        "newer save settles first",
        json!({ "renewed": renewed, "settled": settled, "next": next }),
        json!({
            "renewed": { "block": false, "stored": record(ROTATED_REFRESH) },
            "settled": { "block": false, "stored": record(ROTATED_REFRESH) },
            "next": {
                "requests": [ACCESS, USER],
                "refresh": ROTATED_REFRESH,
                "connected": true,
                "saved": "remembered",
            },
        }),
    ));

    let failed: Vec<_> = rows.iter().filter(|(_, seen, want)| seen != want).collect();
    assert!(failed.is_empty(), "case, seen, wanted: {failed:#?}");
}

// Wait, bounded, until a Disconnect has moved the epoch past `epoch`: it has dropped the session
// and raised the block, and is waiting for the store the held work still occupies.
async fn disconnect_reached_cell(state: &GithubSession, epoch: u64) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while lock_field(&state.cell).epoch == epoch {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the disconnect never reached the session");
}

// A renewal's record save is already in the store when Disconnect lands. Whatever the save writes
// afterwards is Disconnect's to remove: the block stands until the delete is verified, and no
// start restores it.
#[tokio::test]
async fn a_renewal_save_held_across_a_disconnect_leaves_no_record_to_restore() {
    for (case, delete_fails) in [("delete verified", false), ("delete fails", true)] {
        let dir = TempDir::new("github-renew-disconnect");
        let block = block_in(&dir);
        let store = FakeStore::holding(&record(REFRESH));
        let renewing_github = rotating_github();
        let state = Arc::new(held_session(
            &store,
            &block,
            &renewing_github.base,
            ten_minutes_left(),
        ));
        let epoch = lock_field(&state.cell).epoch;
        let release = store.hold_save();
        let renewing = tokio::spawn({
            let state = state.clone();
            async move { renew_if_due(&client(), &state).await }
        });
        tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
            .await
            .expect("the renewal never reached the store");
        store.fail_delete.store(delete_fails, Ordering::SeqCst);
        let disconnecting = tokio::task::spawn_blocking({
            let state = state.clone();
            move || disconnect_impl(&state, None)
        });
        disconnect_reached_cell(&state, epoch).await;
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(10), disconnecting)
            .await
            .expect("the disconnect never finished")
            .unwrap();
        let renewed = tokio::time::timeout(Duration::from_secs(10), renewing)
            .await
            .expect("the renewal never finished")
            .unwrap();
        assert_eq!(renewed, Err(GithubFailure::Superseded), "{case}");
        let disconnected = json!({
            "held": held(&state),
            "stored": store.item_text(),
            "block": block.exists(),
            "saved": status_of(&state)["saved"],
        });
        let wanted = if delete_fails {
            json!({
                "held": null,
                "stored": record(ROTATED_REFRESH),
                "block": true,
                "saved": "forget-pending",
            })
        } else {
            json!({ "held": null, "stored": null, "block": false, "saved": "forgotten" })
        };
        assert_eq!(disconnected, wanted, "{case}");

        store.fail_delete.store(false, Ordering::SeqCst);
        let github = rotating_github();
        let (_, status) = restart(&store, &block, &github.base).await;
        assert_eq!(
            json!({
                "requests": github.request_lines(),
                "connected": status["connected"],
                "stored": store.item_text(),
                "block": block.exists(),
            }),
            json!({ "requests": [], "connected": false, "stored": null, "block": false }),
            "{case}"
        );
    }
}

async fn disconnect_finished(disconnecting: tokio::task::JoinHandle<Vec<&'static str>>) {
    tokio::time::timeout(Duration::from_secs(10), disconnecting)
        .await
        .expect("the disconnect never finished")
        .unwrap();
}

// A renewal granted for a sign-in that was disconnected never replaces a newer sign-in's token,
// whether Disconnect lands while GitHub's grant is still held or while its record is being saved.
// With the grant held, Disconnect finishes before the newer sign-in, so its delete is never skipped.
#[tokio::test]
async fn a_renewal_granted_for_a_disconnected_sign_in_never_replaces_a_newer_token() {
    for (case, hold_grant) in [("grant held", true), ("record save held", false)] {
        let dir = TempDir::new("github-renew-newer");
        let store = FakeStore::holding(&record(REFRESH));
        let github = serve_in_order(
            vec![json_response(200, &granted(ROTATED_TOKEN, ROTATED_REFRESH))],
            hold_grant.then_some(0),
        );
        let state = Arc::new(held_session(
            &store,
            &block_in(&dir),
            &github.base,
            ten_minutes_left(),
        ));
        let epoch = lock_field(&state.cell).epoch;
        let release = (!hold_grant).then(|| store.hold_save());
        let renewing = tokio::spawn({
            let state = state.clone();
            async move { renew_if_due(&client(), &state).await }
        });
        if hold_grant {
            github.wait_received().await;
        } else {
            tokio::time::timeout(Duration::from_secs(10), store.save_entered.notified())
                .await
                .expect("the renewal never reached the store");
        }
        let disconnecting = tokio::task::spawn_blocking({
            let state = state.clone();
            move || disconnect_impl(&state, None)
        });
        disconnect_reached_cell(&state, epoch).await;
        let disconnecting = if hold_grant {
            disconnect_finished(disconnecting).await;
            None
        } else {
            Some(disconnecting)
        };
        let fresh = Session {
            token: "ghu_fresh".into(),
            login: LOGIN.into(),
            user_id: None,
            expires_at: SystemTime::now() + Duration::from_secs(3600),
            refresh: "ghr_fresh".into(),
        };
        let signed_in = lock_field(&state.cell).epoch;
        commit_if_current(&mut lock_field(&state.cell), signed_in, fresh).unwrap();
        let installed = lock_field(&state.cell).saved;
        github.release();
        if let Some(release) = release {
            release.send(()).unwrap();
        }
        if let Some(disconnecting) = disconnecting {
            disconnect_finished(disconnecting).await;
        }
        let renewed = tokio::time::timeout(Duration::from_secs(10), renewing)
            .await
            .expect("the renewal never finished")
            .unwrap();
        assert_eq!(renewed, Err(GithubFailure::Superseded), "{case}");
        assert_eq!(held(&state), kept("ghu_fresh", "ghr_fresh"), "{case}");
        let cell = lock_field(&state.cell);
        assert_eq!(cell.saved, installed, "{case}");
        assert_eq!(cell.renewed_away, None, "{case}");
        if hold_grant {
            assert_eq!(store.save_texts(), Vec::<String>::new(), "{case}");
            assert_eq!(store.item_text(), None, "{case}");
        }
    }
}

#[tokio::test]
async fn a_refused_renewal_ends_the_sign_in_and_removes_the_record() {
    let dir = TempDir::new("github-renew-refused");
    let store = FakeStore::holding(&record(REFRESH));
    let github = scripted_http_server(vec![(
        ACCESS.into(),
        json_response(400, &json!({ "error": "bad_refresh_token" })),
    )]);
    let state = held_session(&store, &block_in(&dir), &github.base, ten_minutes_left());
    let (read, _) = fetch_project(&github.base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::AuthExpired));
    let status = status_of(&state);
    assert_eq!(
        json!({
            "requests": github.request_lines(),
            "connected": status["connected"],
            "saved": status["saved"],
            "stored": store.item_text(),
        }),
        json!({ "requests": [ACCESS], "connected": false, "saved": "ended", "stored": null })
    );
}

#[tokio::test]
async fn a_network_failure_during_renewal_keeps_the_sign_in() {
    let dropped = scripted_http_server(vec![(ACCESS.into(), String::new())]);

    // Ten minutes left: the read goes on with the token it holds.
    let dir = TempDir::new("github-renew-offline");
    let store = FakeStore::holding(&record(REFRESH));
    let fixture = project_fixture();
    let github = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = held_session(&store, &block_in(&dir), &dropped.base, ten_minutes_left());
    let (read, _) = fetch_project(&github.base, &state).await;
    assert!(read.is_ok(), "{:?}", read.err());
    assert!(
        github
            .raw_requests()
            .iter()
            .all(|raw| raw.contains(&format!("Bearer {TOKEN}"))),
        "the read spends the token it holds"
    );
    assert_eq!(held(&state), kept(TOKEN, REFRESH));
    assert_eq!(store.item_text(), Some(record(REFRESH)));
    assert_eq!(status_of(&state)["saved"], "remembered");

    // Lapsed: the read stops on the network failure and sends nothing.
    let dir = TempDir::new("github-renew-offline");
    let store = FakeStore::holding(&record(REFRESH));
    let unread = scripted_http_server(Vec::new());
    let state = held_session(
        &store,
        &block_in(&dir),
        &dropped.base,
        SystemTime::now() - Duration::from_secs(1),
    );
    let (read, _) = fetch_project(&unread.base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::NetworkError));
    assert!(unread.request_lines().is_empty());
    assert_eq!(held(&state), kept(TOKEN, REFRESH));
    assert_eq!(store.item_text(), Some(record(REFRESH)));
    assert_eq!(status_of(&state)["saved"], "remembered");
}

#[tokio::test]
async fn credential_writes_hold_keeps_the_renewal_gate_while_it_runs() {
    let dir = TempDir::new("github-hold-renewal");
    let store = FakeStore::holding(&record(REFRESH));
    let github = rotating_github();
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(&store, &block_in(&dir), &github.base));
    restore_once(&client(), &github.base, &state).await;

    let held = state
        .with_credential_writes_held(Duration::from_secs(120), || {
            state.renewal.try_lock().is_err()
        })
        .await;
    assert_eq!(held, Some(true));
    assert!(state.renewal.try_lock().is_ok());
}
