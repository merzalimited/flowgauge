use super::*;
use crate::diagnostics::{tail_str, DIAGNOSTICS_TAIL_BYTES};
use crate::jira::oauth::{
    current_oauth_attempt, finish_oauth_grant, install_oauth, jira_oauth_select_site_impl,
    OAuthBeginResult, SiteCandidate,
};
use crate::jira::session::{
    authenticate_basic, begin_credential_attempt, disconnect_session, queue_delete_with_launcher,
    queue_save, resolve_session, restore_saved_once, retry_saved_restore, JiraAccount,
};
use crate::jira::test_support::{
    install_for_test, install_replacement_basic, oauth_sign_in_fixture,
    refuse_delete_worker_launch, replacement_fixture, test_status_channel, FirstSaveBarrierStore,
    LoggingMemoryStore, MemoryStore, ReplacementSaveFault, SaveDeleteBarrierStore, FIRST_CLOUDID,
    SECOND_CLOUDID,
};
use crate::jira::transport::{get_json, post_json};
use crate::test_support::{
    isolated_test_owner, json_response, request_line, request_line_is_text, scripted_http_server,
    scripted_http_server_holding, scripted_http_server_in_turn, ProcessLogCapture,
};
use std::io::{Read, Write};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::Manager;

const SAVED_OAUTH_RECORD: &[u8] = br#"{"version":2,"cloudid":"1324a887-8877-4dc0-a8e4-abc123def456","site":"second.atlassian.net","refresh":"refresh-1"}"#;
const ROTATED_OAUTH_RECORD: &[u8] = br#"{"version":2,"cloudid":"1324a887-8877-4dc0-a8e4-abc123def456","site":"second.atlassian.net","refresh":"refresh-2"}"#;

// Points `state` at `store` and at the loopback `origin` standing in for the relay and Atlassian.
fn oauth_restore_fixture(
    state: &JiraSession,
    label: &str,
    store: std::sync::Arc<dyn crate::jira_credentials::CredentialStore>,
    origin: &str,
) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!(
        "flowgauge-1515-restore-{label}-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.oauth_origin_for_test) = Some(origin.to_string());
    root
}

#[tokio::test(start_paused = true)]
async fn oauth_timer_renews_before_expiry_without_a_request() {
    let (save_entered, save_seen) = std::sync::mpsc::channel();
    let (save_release, save_wait) = std::sync::mpsc::channel();
    let (delete_entered, _delete_seen) = std::sync::mpsc::channel();
    let (_delete_release, delete_wait) = std::sync::mpsc::channel();
    let store = Arc::new(SaveDeleteBarrierStore {
        save_entered,
        save_release: Mutex::new(save_wait),
        delete_entered,
        delete_release: Mutex::new(delete_wait),
        item: Mutex::new(None),
    });
    let (restored_entered, restored_saves) = std::sync::mpsc::channel();
    let (restored_release, restored_wait) = std::sync::mpsc::channel();
    let (restored_delete, _restored_delete_seen) = std::sync::mpsc::channel();
    let (_restored_delete_release, restored_delete_wait) = std::sync::mpsc::channel();
    let restored_store = Arc::new(SaveDeleteBarrierStore {
        save_entered: restored_entered,
        save_release: Mutex::new(restored_wait),
        delete_entered: restored_delete,
        delete_release: Mutex::new(restored_delete_wait),
        item: Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec())),
    });
    let (restore_save, restore_save_seen) = tokio::sync::oneshot::channel();
    let (restore_timer, restore_timer_seen) = tokio::sync::oneshot::channel();
    let (picker_entered, picker_saves) = std::sync::mpsc::channel();
    let (picker_release, picker_wait) = std::sync::mpsc::channel();
    let (picker_delete, _picker_delete_seen) = std::sync::mpsc::channel();
    let (_picker_delete_release, picker_delete_wait) = std::sync::mpsc::channel();
    let picker_store = Arc::new(SaveDeleteBarrierStore {
        save_entered: picker_entered,
        save_release: Mutex::new(picker_wait),
        delete_entered: picker_delete,
        delete_release: Mutex::new(picker_delete_wait),
        item: Mutex::new(None),
    });
    let (picker_save, picker_save_seen) = tokio::sync::oneshot::channel();
    let (picker_timer, picker_timer_seen) = tokio::sync::oneshot::channel();
    let (failed_restore_arrived, failed_restore_posts) = std::sync::mpsc::channel();
    let (failed_restore_timer, failed_restore_timer_seen) = tokio::sync::oneshot::channel();
    let (failed_signin_arrived, failed_signin_posts) = std::sync::mpsc::channel();
    let (failed_signin_timer, failed_signin_timer_seen) = tokio::sync::oneshot::channel();
    let (ready, ready_seen) = tokio::sync::oneshot::channel();
    let (initial, initial_seen) = tokio::sync::oneshot::channel();
    let (rotation, rotation_seen) = tokio::sync::oneshot::channel();
    let (finish, held) = std::sync::mpsc::channel::<()>();
    // Tokio's native blocking-I/O guard prevents paused-time auto-advance.
    let io_guard = tokio::task::spawn_blocking(move || {
        let _ = ready.send(());
        let _ = initial.send(save_seen.recv_timeout(Duration::from_secs(5)));
        let _ = rotation.send(save_seen.recv_timeout(Duration::from_secs(5)));
        let _ = restore_save.send(restored_saves.recv_timeout(Duration::from_secs(5)));
        let _ = restore_timer.send(restored_saves.recv_timeout(Duration::from_secs(5)));
        let _ = picker_save.send(picker_saves.recv_timeout(Duration::from_secs(5)));
        let _ = picker_timer.send(picker_saves.recv_timeout(Duration::from_secs(5)));
        let _ =
            failed_restore_timer.send(failed_restore_posts.recv_timeout(Duration::from_secs(5)));
        let _ = failed_signin_timer.send(failed_signin_posts.recv_timeout(Duration::from_secs(5)));
        let _ = held.recv();
    });
    ready_seen.await.unwrap();
    let server = scripted_http_server(vec![
        (
            "GET /oauth/token/accessible-resources".into(),
            json_response(
                200,
                &json!([{
                    "id": FIRST_CLOUDID, "url":"https://second.atlassian.net", "name":"Second",
                    "scopes":["read:jira-work"]
                }]),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(200, &json!({"displayName":"Synthetic User"})),
        ),
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"access-2", "refresh_token":"refresh-2", "expires_in":120}),
            ),
        ),
    ]);
    let state = JiraSession::default();
    let root = oauth_restore_fixture(&state, "timer-idle", store.clone(), &server.base);
    let (observer, updates) = test_status_channel();
    let received_at = tokio::time::Instant::now();
    finish_oauth_grant(
        &state,
        current_oauth_attempt(&state),
        observer,
        &http_client().unwrap(),
        &json!({
            "access_token":"access-1", "refresh_token":"refresh-1", "expires_in":120
        }),
    )
    .await
    .unwrap();
    initial_seen.await.unwrap().unwrap();
    save_release.send(()).unwrap();
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["credentials"]["savePending"], true);
    let saved = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(saved["credentials"]["remembered"], true);
    assert_eq!(tokio::time::Instant::now(), received_at);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(107)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        0
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    rotation_seen
        .await
        .unwrap()
        .expect("120-second provider lifetime must renew at 108 seconds without a Jira request");
    assert_eq!(
        tokio::time::Instant::now(),
        received_at + Duration::from_secs(108)
    );
    assert_eq!(
        server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        1
    );
    assert_eq!(lock_field(&store.item).as_deref(), Some(SAVED_OAUTH_RECORD));
    save_release.send(()).unwrap();
    let (auth, _, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = auth else {
        panic!("renewable OAuth")
    };
    let settled = owner.gate.lock().await;
    assert_eq!(
        lock_field(&store.item).as_deref(),
        Some(ROTATED_OAUTH_RECORD)
    );
    drop(settled);
    assert!(
        updates.try_recv().is_err(),
        "successful renewal does not repeat connected status"
    );
    begin_credential_attempt(&state, test_status_channel().0);
    let restored_server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"restored-access", "refresh_token":"refresh-2", "expires_in":120}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(200, &json!({"displayName":"Synthetic User"})),
        ),
    ]);
    let restored_state = Arc::new(JiraSession::default());
    let restored_root = oauth_restore_fixture(
        &restored_state,
        "timer-restored",
        restored_store.clone(),
        &restored_server.base,
    );
    let (observer, restored_updates) = test_status_channel();
    lock_field(&restored_state.session).observer = Some(observer);
    let restore_start = tokio::time::Instant::now();
    let restore = {
        let state = restored_state.clone();
        tokio::spawn(async move { restore_saved_once(&state).await })
    };
    restore_save_seen.await.unwrap().unwrap();
    assert_eq!(restored_server.request_lines(), vec!["POST /relay"]);
    restored_release.send(()).unwrap();
    restore.await.unwrap();
    assert_eq!(
        restored_updates
            .recv_timeout(Duration::from_secs(5))
            .unwrap()["credentials"]["restorePending"],
        true
    );
    assert_eq!(
        restored_updates
            .recv_timeout(Duration::from_secs(5))
            .unwrap()["credentials"]["remembered"],
        true
    );
    assert_eq!(tokio::time::Instant::now(), restore_start);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(107)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        restored_server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        1
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    restore_timer_seen.await.unwrap().expect(
        "startup restore must start proactive renewal at its receipt-time 108-second deadline",
    );
    restored_release.send(()).unwrap();
    let (auth, _, _, _) = resolve_session(&restored_state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = auth else {
        panic!("restored renewable OAuth")
    };
    let settled = owner.gate.lock().await;
    assert_eq!(
        lock_field(&restored_store.item).as_deref(),
        Some(ROTATED_OAUTH_RECORD)
    );
    drop(settled);
    let grants: Vec<Value> = restored_server
        .raw_requests()
        .iter()
        .filter(|raw| request_line(raw) == "POST /relay")
        .map(|raw| serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap())
        .collect();
    assert_eq!(
        grants,
        vec![
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-1"}),
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-2"})
        ]
    );
    assert!(restored_updates.try_recv().is_err());
    begin_credential_attempt(&restored_state, test_status_channel().0);
    std::fs::remove_dir_all(restored_root).unwrap();
    let picker_server = scripted_http_server(vec![
        (
            "GET /oauth/token/accessible-resources".into(),
            json_response(
                200,
                &json!([
                    {"id":FIRST_CLOUDID,"url":"https://first.atlassian.net","name":"First","scopes":["read:jira-work"]},
                    {"id":SECOND_CLOUDID,"url":"https://second.atlassian.net","name":"Second","scopes":["read:jira-work"]}
                ]),
            ),
        ),
        (
            format!("GET /ex/jira/{SECOND_CLOUDID}/rest/api/3/myself"),
            json_response(200, &json!({"displayName":"Synthetic User"})),
        ),
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"picked-access-2","refresh_token":"refresh-2","expires_in":120}),
            ),
        ),
    ]);
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let picker_state = app.state::<JiraSession>();
    let picker_root = oauth_restore_fixture(
        &picker_state,
        "timer-picker",
        picker_store.clone(),
        &picker_server.base,
    );
    let picked_at = tokio::time::Instant::now();
    let choices = finish_oauth_grant(
        &picker_state,
        current_oauth_attempt(&picker_state),
        test_status_channel().0,
        &http_client().unwrap(),
        &json!({
            "access_token":"picked-access-1","refresh_token":"refresh-1","expires_in":120
        }),
    )
    .await
    .unwrap();
    assert!(matches!(choices, OAuthBeginResult::ChooseSite { .. }));
    tokio::time::advance(Duration::from_secs(60)).await;
    let (observer, picker_updates) = test_status_channel();
    jira_oauth_select_site_impl(app.state(), 1, observer)
        .await
        .unwrap();
    picker_save_seen.await.unwrap().unwrap();
    picker_release.send(()).unwrap();
    picker_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        picker_updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["remembered"],
        true
    );
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(47)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        picker_server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        0
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    picker_timer_seen.await.unwrap().expect("a 60-second picker delay leaves 48 seconds before renewal, without resetting provider expiry");
    assert_eq!(
        tokio::time::Instant::now(),
        picked_at + Duration::from_secs(108)
    );
    picker_release.send(()).unwrap();
    let (auth, _, _, _) = resolve_session(&picker_state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = auth else {
        panic!("selected renewable OAuth")
    };
    let settled = owner.gate.lock().await;
    let saved: Value =
        serde_json::from_slice(lock_field(&picker_store.item).as_ref().unwrap()).unwrap();
    assert_eq!(saved["cloudid"], SECOND_CLOUDID);
    assert_eq!(saved["refresh"], "refresh-2");
    drop(settled);
    assert_eq!(
        picker_server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        1
    );
    assert!(picker_updates.try_recv().is_err());
    begin_credential_attempt(&picker_state, test_status_channel().0);
    std::fs::remove_dir_all(picker_root).unwrap();
    for (path, arrived, timer_seen) in [
        ("restore", failed_restore_arrived, failed_restore_timer_seen),
        ("sign-in", failed_signin_arrived, failed_signin_timer_seen),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let relay_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let server_count = relay_count.clone();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            loop {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut buf = [0_u8; 4096];
                while let Ok(n) = socket.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buf[..n]);
                    if !request_line_is_text(&bytes) {
                        break;
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let declared = text[..end]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() - end - 4 >= declared {
                            break;
                        }
                    }
                }
                if bytes.is_empty() {
                    return requests;
                }
                if !request_line_is_text(&bytes) {
                    continue;
                }
                let raw = String::from_utf8(bytes).unwrap();
                let line = request_line(&raw);
                if line == "GET /" {
                    let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                    continue;
                }
                let response = if line == "POST /relay" {
                    let post = server_count.fetch_add(1, Ordering::SeqCst) + 1;
                    if post == if path == "restore" { 2 } else { 1 } {
                        let _ = arrived.send(());
                    }
                    json_response(
                        200,
                        &json!({"access_token":format!("access-{}", post + 1),
                        "refresh_token":format!("refresh-{}", post + 1), "expires_in":120}),
                    )
                } else if line == "GET /oauth/token/accessible-resources" {
                    json_response(
                        200,
                        &json!([{"id":FIRST_CLOUDID,"url":"https://second.atlassian.net",
                        "name":"Second","scopes":["read:jira-work"]}]),
                    )
                } else {
                    json_response(200, &json!({"displayName":"Synthetic User"}))
                };
                requests.push(raw);
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        let (state, store, root) = replacement_fixture(
            &format!("timer-session-only-{path}"),
            ReplacementSaveFault::Write,
        );
        if path == "restore" {
            *lock_field(&store.item) = Some(SAVED_OAUTH_RECORD.to_vec());
        }
        *lock_field(&state.oauth_origin_for_test) = Some(origin.clone());
        let (observer, updates) = test_status_channel();
        let receipt = tokio::time::Instant::now();
        if path == "restore" {
            lock_field(&state.session).observer = Some(observer);
            restore_saved_once(&state).await;
        } else {
            finish_oauth_grant(
                &state,
                current_oauth_attempt(&state),
                observer,
                &http_client().unwrap(),
                &json!({
                    "access_token":"access-1","refresh_token":"refresh-1","expires_in":120
                }),
            )
            .await
            .unwrap();
        }
        loop {
            let status = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            if status["connected"] == true
                && status["credentials"]["savePending"] == false
                && status["credentials"]["cleanupPending"] == false
            {
                assert_eq!(status["credentials"]["remembered"], false);
                assert_eq!(status["credentials"]["issue"], "unavailable");
                break;
            }
        }
        assert!(lock_field(&store.item).is_none());
        *lock_field(&store.save_fault) = ReplacementSaveFault::None;
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(107)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            relay_count.load(Ordering::SeqCst),
            usize::from(path == "restore")
        );
        tokio::time::advance(Duration::from_secs(1)).await;
        timer_seen
            .await
            .unwrap()
            .expect("session-only persistence failure still starts the expiry timer");
        assert_eq!(
            tokio::time::Instant::now(),
            receipt + Duration::from_secs(108)
        );
        let (auth, _, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        let RequestAuth::OAuth { owner, .. } = auth else {
            panic!("session-only renewable OAuth")
        };
        let settled = owner.gate.lock().await;
        let saved: Value =
            serde_json::from_slice(lock_field(&store.item).as_ref().unwrap()).unwrap();
        assert_eq!(
            saved["refresh"],
            if path == "restore" {
                "refresh-3"
            } else {
                "refresh-2"
            }
        );
        drop(settled);
        let remembered = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(remembered["credentials"]["remembered"], true);
        assert_eq!(remembered["credentials"]["issue"], Value::Null);
        assert_eq!(
            relay_count.load(Ordering::SeqCst),
            if path == "restore" { 2 } else { 1 }
        );
        begin_credential_attempt(&state, test_status_channel().0);
        drop(std::net::TcpStream::connect(origin.trim_start_matches("http://")).unwrap());
        let requests = server.join().unwrap();
        let latest_grant: Value = requests
            .iter()
            .rev()
            .find(|raw| request_line(raw) == "POST /relay")
            .map(|raw| serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap())
            .unwrap();
        assert_eq!(
            latest_grant,
            json!({"grant_type":"refresh_token", "refresh_token":if path == "restore" { "refresh-2" } else { "refresh-1" }})
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    let no_refresh_state = JiraSession::default();
    let (_store, no_refresh_root, no_refresh_server) = oauth_sign_in_fixture(
        &no_refresh_state,
        "timer-no-refresh",
        &[(FIRST_CLOUDID, "second.atlassian.net", "Second")],
        FIRST_CLOUDID,
    );
    let (observer, no_refresh_updates) = test_status_channel();
    finish_oauth_grant(
        &no_refresh_state,
        current_oauth_attempt(&no_refresh_state),
        observer,
        &http_client().unwrap(),
        &json!({
            "access_token":"no-refresh-access", "expires_in":120
        }),
    )
    .await
    .unwrap();
    no_refresh_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    let terminal = no_refresh_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(terminal["credentials"]["issue"], "not-issued");
    let (auth, _, _, _) = resolve_session(&no_refresh_state, "second.atlassian.net").unwrap();
    assert!(matches!(auth, RequestAuth::Fixed(ref header) if header == "Bearer no-refresh-access"));
    tokio::time::advance(Duration::from_secs(120)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        no_refresh_server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        0
    );
    std::fs::remove_dir_all(no_refresh_root).unwrap();
    drop(finish);
    io_guard.await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(start_paused = true)]
async fn oauth_timer_and_requests_share_one_rotation() {
    let (save_entered, save_seen) = std::sync::mpsc::channel();
    let (save_release, save_wait) = std::sync::mpsc::channel();
    let (delete_entered, _delete_seen) = std::sync::mpsc::channel();
    let (_delete_release, delete_wait) = std::sync::mpsc::channel();
    let store = Arc::new(SaveDeleteBarrierStore {
        save_entered,
        save_release: Mutex::new(save_wait),
        delete_entered,
        delete_release: Mutex::new(delete_wait),
        item: Mutex::new(None),
    });
    let (ready, ready_seen) = tokio::sync::oneshot::channel();
    let (initial, initial_seen) = tokio::sync::oneshot::channel();
    let (request_rotation, request_rotation_seen) = tokio::sync::oneshot::channel();
    let (timer_rotation, timer_rotation_seen) = tokio::sync::oneshot::channel();
    let (finish, held) = std::sync::mpsc::channel::<()>();
    let io_guard = tokio::task::spawn_blocking(move || {
        let _ = ready.send(());
        let _ = initial.send(save_seen.recv_timeout(Duration::from_secs(5)));
        let _ = request_rotation.send(save_seen.recv_timeout(Duration::from_secs(5)));
        let _ = timer_rotation.send(save_seen.recv_timeout(Duration::from_secs(5)));
        let _ = held.recv();
    });
    ready_seen.await.unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let relay_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server_count = relay_count.clone();
    let server_store = store.clone();
    let server = std::thread::spawn(move || {
        let mut requests = Vec::new();
        loop {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                if !request_line_is_text(&bytes) {
                    break;
                }
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                return requests;
            }
            if !request_line_is_text(&bytes) {
                continue;
            }
            let raw = String::from_utf8(bytes).unwrap();
            if request_line(&raw) == "GET /" {
                let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                continue;
            }
            let response = if request_line(&raw) == "POST /relay" {
                let generation = server_count.fetch_add(1, Ordering::SeqCst) + 2;
                json_response(
                    200,
                    &json!({"access_token":format!("access-{generation}"),
                    "refresh_token":format!("refresh-{generation}"), "expires_in":120}),
                )
            } else if raw
                .to_ascii_lowercase()
                .contains("authorization: bearer access-1\r\n")
            {
                json_response(401, &json!({}))
            } else {
                let saved: Value =
                    serde_json::from_slice(lock_field(&server_store.item).as_ref().unwrap())
                        .unwrap();
                let expected = if raw
                    .to_ascii_lowercase()
                    .contains("authorization: bearer access-2\r\n")
                {
                    "refresh-2"
                } else {
                    "refresh-3"
                };
                assert_eq!(
                    saved["refresh"], expected,
                    "saved rotation precedes Jira transmission: {raw}"
                );
                json_response(200, &json!({"ok":true}))
            };
            requests.push(raw);
            socket.write_all(response.as_bytes()).unwrap();
        }
    });
    let state = Arc::new(JiraSession::default());
    let root = oauth_restore_fixture(&state, "timer-request-race", store.clone(), &origin);
    let (observer, updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, observer);
    let candidate = SiteCandidate {
        cloudid: FIRST_CLOUDID.into(),
        site_url: "second.atlassian.net".into(),
        name: "Second".into(),
    };
    let received_at = tokio::time::Instant::now();
    install_oauth(
        &state,
        mine,
        &candidate,
        JiraAccount::default(),
        oauth_tokens(
            &json!({
                "access_token":"access-1", "refresh_token":"refresh-1", "expires_in":120
            }),
            received_at,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    initial_seen.await.unwrap().unwrap();
    save_release.send(()).unwrap();
    assert_eq!(
        updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["savePending"],
        true
    );
    assert_eq!(
        updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["remembered"],
        true
    );
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(60)).await;
    let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    let early_url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
    let early = tokio::spawn(async move {
        get_json(
            &client,
            early_url,
            &auth,
            "/resource",
            &AtomicBool::new(false),
        )
        .await
    });
    request_rotation_seen.await.unwrap().unwrap();
    save_release.send(()).unwrap();
    assert_eq!(early.await.unwrap().unwrap(), json!({"ok":true}));
    // The request's receipt at 60 seconds shifts the next 108-second deadline to 168.
    tokio::time::advance(Duration::from_secs(107)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        relay_count.load(Ordering::SeqCst),
        1,
        "the stale 108-second deadline must not spend another token"
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    timer_rotation_seen
        .await
        .unwrap()
        .expect("request rotation must rearm the next provider deadline at 168 seconds");
    let mut concurrent = Vec::new();
    for _ in 0..2 {
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        let url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
        concurrent.push(tokio::spawn(async move {
            get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
        }));
    }
    tokio::task::yield_now().await;
    save_release.send(()).unwrap();
    for request in concurrent {
        assert_eq!(request.await.unwrap().unwrap(), json!({"ok":true}));
    }
    assert_eq!(
        relay_count.load(Ordering::SeqCst),
        2,
        "timer and concurrent requests share one rotation"
    );
    drop(std::net::TcpStream::connect(origin.trim_start_matches("http://")).unwrap());
    let requests = server.join().unwrap();
    let grants: Vec<Value> = requests
        .iter()
        .filter(|raw| request_line(raw) == "POST /relay")
        .map(|raw| serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap())
        .collect();
    assert_eq!(
        grants,
        vec![
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-1"}),
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-2"})
        ]
    );
    assert_eq!(
        requests
            .iter()
            .filter(|raw| raw
                .to_ascii_lowercase()
                .contains("authorization: bearer access-3\r\n"))
            .count(),
        2
    );
    assert!(updates.try_recv().is_err());
    begin_credential_attempt(&state, test_status_channel().0);
    drop(finish);
    io_guard.await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(start_paused = true)]
async fn oauth_timer_stops_after_retirement_or_network_failure() {
    let (ready, ready_seen) = tokio::sync::oneshot::channel();
    let (finish, held) = std::sync::mpsc::channel::<()>();
    let io_guard = tokio::task::spawn_blocking(move || {
        let _ = ready.send(());
        let _ = held.recv();
    });
    ready_seen.await.unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let relay_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server_count = relay_count.clone();
    let (rearmed, rearmed_seen) = tokio::sync::oneshot::channel();
    let server = std::thread::spawn(move || {
        let mut requests = Vec::new();
        let mut rearmed = Some(rearmed);
        loop {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                if !request_line_is_text(&bytes) {
                    break;
                }
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                return requests;
            }
            if !request_line_is_text(&bytes) {
                continue;
            }
            let raw = String::from_utf8(bytes).unwrap();
            if request_line(&raw) == "GET /" {
                let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                continue;
            }
            let response = if request_line(&raw) == "POST /relay" {
                let attempt = server_count.fetch_add(1, Ordering::SeqCst) + 1;
                if attempt == 3 {
                    let _ = rearmed.take().unwrap().send(());
                }
                if attempt == 1 {
                    json_response(502, &json!({}))
                } else {
                    json_response(
                        200,
                        &json!({"access_token":format!("access-{attempt}"),
                    "refresh_token":format!("refresh-{attempt}"), "expires_in":120}),
                    )
                }
            } else {
                json_response(200, &json!({"ok":true}))
            };
            requests.push(raw);
            socket.write_all(response.as_bytes()).unwrap();
        }
    });
    let state = JiraSession::default();
    let store = Arc::new(MemoryStore(Mutex::new(None)));
    let root = oauth_restore_fixture(&state, "timer-network", store.clone(), &origin);
    let (network, network_seen) = tokio::sync::oneshot::channel();
    let (status, updates) = std::sync::mpsc::channel();
    let network = Mutex::new(Some(network));
    let observer = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(text) = body {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["credentials"]["issue"] == "network" {
                if let Some(sender) = lock_field(&network).take() {
                    let _ = sender.send(value.clone());
                }
            }
            let _ = status.send(value);
        }
        Ok(())
    });
    let mine = begin_credential_attempt(&state, observer);
    let candidate = SiteCandidate {
        cloudid: FIRST_CLOUDID.into(),
        site_url: "second.atlassian.net".into(),
        name: "Second".into(),
    };
    install_oauth(
        &state,
        mine,
        &candidate,
        JiraAccount::default(),
        oauth_tokens(
            &json!({
                "access_token":"access-1", "refresh_token":"refresh-1", "expires_in":120
            }),
            tokio::time::Instant::now(),
        )
        .unwrap(),
    )
    .await
    .unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = &auth else {
        panic!("renewable OAuth")
    };
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(108)).await;
    let failed = network_seen.await.unwrap();
    assert_eq!(failed["connected"], true);
    assert_eq!(failed["credentials"]["remembered"], true);
    tokio::task::yield_now().await;
    let settled = owner.gate.lock().await;
    assert_eq!(
        relay_count.load(Ordering::SeqCst),
        1,
        "transient timer failure must park, never spend a second refresh in the background"
    );
    assert_eq!(lock_field(&store.0).as_deref(), Some(SAVED_OAUTH_RECORD));
    drop(settled);
    tokio::time::advance(Duration::from_secs(3600)).await;
    tokio::task::yield_now().await;
    let settled = owner.gate.lock().await;
    assert_eq!(relay_count.load(Ordering::SeqCst), 1);
    drop(settled);
    assert_eq!(
        get_json(
            &client,
            reqwest::Url::parse(&format!("{origin}/resource")).unwrap(),
            &auth,
            "/resource",
            &AtomicBool::new(false)
        )
        .await
        .unwrap(),
        json!({"ok":true})
    );
    assert_eq!(
        relay_count.load(Ordering::SeqCst),
        2,
        "a real request may retry the original refresh"
    );
    assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
    tokio::time::advance(Duration::from_secs(108)).await;
    rearmed_seen
        .await
        .expect("a successful real-request retry rearms proactive renewal");
    let settled = owner.gate.lock().await;
    assert_eq!(relay_count.load(Ordering::SeqCst), 3);
    let saved: Value = serde_json::from_slice(lock_field(&store.0).as_ref().unwrap()).unwrap();
    assert_eq!(saved["refresh"], "refresh-3");
    drop(settled);
    let retired = Arc::downgrade(owner);
    drop(auth);
    let (observer, disconnected) = test_status_channel();
    disconnect_session(&state, observer).await.unwrap();
    assert_eq!(
        disconnected.recv_timeout(Duration::from_secs(5)).unwrap()["connected"],
        false
    );
    tokio::task::yield_now().await;
    assert!(
        retired.upgrade().is_none(),
        "retirement wakes and releases the timer before its next deadline"
    );
    tokio::time::advance(Duration::from_secs(108)).await;
    tokio::task::yield_now().await;
    assert_eq!(relay_count.load(Ordering::SeqCst), 3);
    drop(std::net::TcpStream::connect(origin.trim_start_matches("http://")).unwrap());
    let requests = server.join().unwrap();
    let grants: Vec<Value> = requests
        .iter()
        .filter(|raw| request_line(raw) == "POST /relay")
        .map(|raw| serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap())
        .collect();
    assert_eq!(
        grants,
        vec![
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-1"}),
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-1"}),
            json!({"grant_type":"refresh_token", "refresh_token":"refresh-2"})
        ]
    );
    std::fs::remove_dir_all(root).unwrap();
    let replacement_state = JiraSession::default();
    let (_store, replacement_root, replacement_server) = oauth_sign_in_fixture(
        &replacement_state,
        "timer-replacement",
        &[(FIRST_CLOUDID, "second.atlassian.net", "Second")],
        FIRST_CLOUDID,
    );
    let (observer, installed_updates) = test_status_channel();
    finish_oauth_grant(&replacement_state, current_oauth_attempt(&replacement_state), observer, &http_client().unwrap(), &json!({
        "access_token":"replacement-access", "refresh_token":"replacement-refresh", "expires_in":120
    })).await.unwrap();
    installed_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    installed_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    let retired = {
        let guard = lock_field(&replacement_state.session);
        let Some(Session::OAuth {
            renewal: Some(owner),
            ..
        }) = &guard.current
        else {
            panic!("renewable OAuth")
        };
        Arc::downgrade(owner)
    };
    tokio::task::yield_now().await;
    let (observer, replacement_updates) = test_status_channel();
    let mine = begin_credential_attempt(&replacement_state, observer);
    install_for_test(
        &replacement_state,
        mine,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "manual-token".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    replacement_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    replacement_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    tokio::task::yield_now().await;
    assert!(
        retired.upgrade().is_none(),
        "replacement wakes and releases the previous timer"
    );
    tokio::time::advance(Duration::from_secs(120)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        replacement_server
            .request_lines()
            .iter()
            .filter(|line| *line == "POST /relay")
            .count(),
        0
    );
    assert!(
        matches!(&lock_field(&replacement_state.session).current, Some(Session::Basic { token, .. }) if token == "manual-token")
    );
    std::fs::remove_dir_all(replacement_root).unwrap();
    drop(finish);
    io_guard.await.unwrap();
}

#[tokio::test]
async fn oauth_runtime_renews_and_replays_once() {
    for case in [
        "get",
        "post",
        "second-401",
        "basic-401",
        "oauth-403",
        "preflight-401",
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            loop {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buf = [0_u8; 4096];
                while let Ok(n) = socket.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let declared = text[..end]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if request.len() - end - 4 >= declared {
                            break;
                        }
                    }
                }
                if request.is_empty() {
                    return requests;
                }
                let raw = String::from_utf8(request).unwrap();
                let line = request_line(&raw);
                let response = if line == "POST /relay" {
                    json_response(
                        200,
                        &json!({"access_token":"access-2", "refresh_token":"refresh-2", "expires_in":3600}),
                    )
                } else if case == "oauth-403" {
                    json_response(403, &json!({}))
                } else if case == "second-401" || case == "preflight-401" {
                    json_response(401, &json!({}))
                } else if raw
                    .to_ascii_lowercase()
                    .contains("authorization: bearer access-2\r\n")
                {
                    json_response(200, &json!({"ok":true}))
                } else {
                    json_response(401, &json!({}))
                };
                requests.push(raw);
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        let state = JiraSession::default();
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(None)));
        let root = oauth_restore_fixture(&state, "runtime-replay", store.clone(), &origin);
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        if case == "preflight-401" {
            if let Some(Session::OAuth { renew_at, .. }) = &mut lock_field(&state.session).current {
                *renew_at = tokio::time::Instant::now() - Duration::from_secs(1);
            }
        }
        let initial_epoch = lock_field(&state.session).epoch;
        let (mut access, _, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        if case == "basic-401" {
            access = RequestAuth::Fixed("Basic test-only".into());
        }
        let client = http_client().unwrap();
        let url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
        let cancel = AtomicBool::new(false);
        let body = json!({"issueIdsOrKeys":["10001"],"maxResults":100});
        let result = if case == "post" {
            post_json(&client, url, &access, "/resource", &body, &cancel).await
        } else {
            get_json(&client, url, &access, "/resource", &cancel).await
        };
        drop(std::net::TcpStream::connect(origin.trim_start_matches("http://")).unwrap());
        let requests = server.join().unwrap();
        let expected = match case {
            "second-401" | "preflight-401" => Err(JiraFailure::OauthRenewalAuthFailed),
            "basic-401" => Err(JiraFailure::AuthFailed),
            "oauth-403" => Err(JiraFailure::Forbidden),
            _ => Ok(json!({"ok":true})),
        };
        assert_eq!(result, expected, "{case}");
        if case == "second-401" || case == "preflight-401" {
            assert_eq!(lock_field(&state.session).epoch, initial_epoch);
            assert!(
                matches!(&lock_field(&state.session).current, Some(Session::OAuth { access, refresh:Some(refresh), .. }) if access == "access-2" && refresh == "refresh-2")
            );
            assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
            assert!(
                updates.try_recv().is_err(),
                "terminal Jira rejection does not revoke the native sign-in"
            );
        }
        let expected_lines = match case {
            "post" => vec!["POST /resource", "POST /relay", "POST /resource"],
            "basic-401" | "oauth-403" => vec!["GET /resource"],
            "preflight-401" => vec!["POST /relay", "GET /resource"],
            _ => vec!["GET /resource", "POST /relay", "GET /resource"],
        };
        assert_eq!(
            requests.iter().map(|r| request_line(r)).collect::<Vec<_>>(),
            expected_lines,
            "{case}"
        );
        if case == "post" {
            for i in [0, 2] {
                assert_eq!(
                    serde_json::from_str::<Value>(requests[i].split_once("\r\n\r\n").unwrap().1)
                        .unwrap(),
                    body,
                    "replay preserves the read-only POST body"
                );
            }
        }
        if case != "basic-401" && case != "oauth-403" {
            assert!(requests
                .last()
                .unwrap()
                .to_ascii_lowercase()
                .contains("authorization: bearer access-2\r\n"));
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn oauth_runtime_joins_rotation_and_stale_rejections() {
    for fail_first in [false, true] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = std::thread::spawn(move || {
            let read = |socket: &mut std::net::TcpStream| {
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut buf = [0_u8; 4096];
                while let Ok(n) = socket.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let declared = text[..end]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() - end - 4 >= declared {
                            break;
                        }
                    }
                }
                String::from_utf8(bytes).unwrap()
            };
            // Both old-generation requests arrive before either refusal is delivered.
            let (mut first, _) = listener.accept().unwrap();
            let first_raw = read(&mut first);
            let (mut second, _) = listener.accept().unwrap();
            let second_raw = read(&mut second);
            let mut requests = vec![first_raw, second_raw];
            first
                .write_all(json_response(401, &json!({})).as_bytes())
                .unwrap();
            second
                .write_all(json_response(401, &json!({})).as_bytes())
                .unwrap();
            let mut relay_count = 0;
            loop {
                let (mut socket, _) = listener.accept().unwrap();
                let raw = read(&mut socket);
                if raw.is_empty() {
                    return requests;
                }
                let response = if request_line(&raw) == "POST /relay" {
                    relay_count += 1;
                    if fail_first && relay_count == 1 {
                        json_response(502, &json!({}))
                    } else {
                        json_response(
                            200,
                            &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
                        )
                    }
                } else if raw
                    .to_ascii_lowercase()
                    .contains("authorization: bearer access-1\r\n")
                {
                    json_response(401, &json!({}))
                } else {
                    json_response(200, &json!({"ok":true}))
                };
                requests.push(raw);
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        let state = JiraSession::default();
        let store = Arc::new(MemoryStore(Mutex::new(None)));
        let root = oauth_restore_fixture(&state, "runtime-join", store, &origin);
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let (auth, client, base, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let cancel = AtomicBool::new(false);
        let url = reqwest::Url::parse(&format!("{base}/resource")).unwrap();
        let (first, second) = futures_util::future::join(
            get_json(&client, url.clone(), &auth, "/resource", &cancel),
            get_json(&client, url.clone(), &auth, "/resource", &cancel),
        )
        .await;
        let expected = if fail_first {
            Err(JiraFailure::OauthRenewalNetwork)
        } else {
            Ok(json!({"ok":true}))
        };
        assert_eq!(first, expected);
        assert_eq!(
            second, expected,
            "both already-running refusals join the same completed attempt, including failure"
        );
        assert_eq!(
            get_json(&client, url, &auth, "/resource", &cancel).await,
            Ok(json!({"ok":true}))
        );
        drop(std::net::TcpStream::connect(origin.trim_start_matches("http://")).unwrap());
        let requests = server.join().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| request_line(r) == "POST /relay")
                .count(),
            if fail_first { 2 } else { 1 },
            "concurrent old-generation refusals share one rotation"
        );
        assert!(requests.last().unwrap().to_ascii_lowercase().contains("authorization: bearer access-2\r\n"),"an auth context resolved before rotation uses the current bearer for its later request");
        assert_eq!(
            lock_field(&state.session).epoch,
            epoch,
            "rotation preserves identity"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn oauth_runtime_persists_before_use_and_keeps_latest_refresh_on_save_failure() {
    {
        let (state, store, root) =
            replacement_fixture("runtime-protection-failure", ReplacementSaveFault::None);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let origin = format!("http://{address}");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorder = requests.clone();
        let observed_store = store.clone();
        let server = std::thread::spawn(move || 'accept: loop {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                if !request_line_is_text(&bytes) {
                    continue 'accept;
                }
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                return;
            }
            let raw = String::from_utf8(bytes).unwrap();
            let line = request_line(&raw);
            if line == "GET /" {
                let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                continue;
            }
            lock_field(&recorder).push(raw.clone());
            let response = match line.as_str() {
                "POST /relay" => {
                    let payload: Value =
                        serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
                    let exchange = lock_field(&recorder)
                        .iter()
                        .filter(|r| request_line(r) == "POST /relay")
                        .count();
                    let (expected, access, refresh) = match exchange {
                        1 => ("refresh-1", "access-2", "refresh-2"),
                        2 => ("refresh-2", "access-3", "refresh-3"),
                        _ => panic!("unexpected refresh exchange {exchange}"),
                    };
                    assert_eq!(payload["refresh_token"], expected);
                    json_response(
                        200,
                        &json!({"access_token":access, "refresh_token":refresh, "expires_in":3600}),
                    )
                }
                "GET /resource"
                    if raw
                        .to_ascii_lowercase()
                        .contains("authorization: bearer access-1\r\n") =>
                {
                    json_response(401, &json!({}))
                }
                "GET /resource" => {
                    assert!(
                        raw.to_ascii_lowercase()
                            .contains("authorization: bearer access-3\r\n"),
                        "unprotected access-2 is never used"
                    );
                    let saved: Value =
                        serde_json::from_slice(lock_field(&observed_store.item).as_ref().unwrap())
                            .unwrap();
                    assert_eq!(
                        saved["refresh"], "refresh-3",
                        "latest refresh is saved before Jira receives access-3"
                    );
                    json_response(200, &json!({"ok":true}))
                }
                _ => panic!("unexpected synthetic request: {line}"),
            };
            socket.write_all(response.as_bytes()).unwrap();
        });
        *lock_field(&state.oauth_origin_for_test) = Some(origin.clone());
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({
                    "access_token":"access-1", "refresh_token":"refresh-1", "expires_in":3600
                }),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["remembered"],
            true
        );
        assert!(
            std::fs::read_dir(&root).unwrap().next().is_none(),
            "only an empty fixture directory is replaced"
        );
        std::fs::remove_dir(&root).unwrap();
        std::fs::write(
            &root,
            b"ordinary fixture file obstructing restore-block parent",
        )
        .unwrap();
        *lock_field(&store.save_fault) = ReplacementSaveFault::Write;
        let (delete_entered, delete_seen) = std::sync::mpsc::channel();
        let (release_delete, held_delete) = std::sync::mpsc::channel();
        *lock_field(&store.held_delete) = Some((delete_entered, held_delete));
        let (auth, client, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let (cleanup_epoch, cleanup_generation) = {
            let cell = lock_field(&state.session);
            let Some(Session::OAuth { generation, .. }) = &cell.current else {
                panic!("initial installed OAuth fixture")
            };
            (cell.epoch, *generation)
        };
        assert_eq!(cleanup_generation, 0);
        let prior_deadlines = match &lock_field(&state.session).current {
            Some(Session::OAuth {
                expires_at,
                renew_at,
                ..
            }) => (*expires_at, *renew_at),
            _ => panic!("installed OAuth fixture"),
        };
        let result = get_json(
            &client,
            reqwest::Url::parse(&format!("{origin}/resource")).unwrap(),
            &auth,
            "/resource",
            &AtomicBool::new(false),
        )
        .await;
        let warning = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(warning["connected"], true);
        assert_eq!(warning["credentials"]["issue"], "restore-block-failed");
        assert_eq!(warning["credentials"]["remembered"], false);
        assert_eq!(warning["credentials"]["cleanupPending"], true);
        assert_eq!(lock_field(&state.session).epoch, epoch);
        assert!(
            matches!(&lock_field(&state.session).current, Some(Session::OAuth {
            access, expires_at, renew_at, generation:0, attempt:1, timer_enabled:false,
            last_result:Some(Err(CredentialIssue::RestoreBlockFailed)), ..
        }) if access == "access-1" && (*expires_at, *renew_at) == prior_deadlines)
        );
        assert_eq!(
            lock_field(&requests)
                .iter()
                .map(|r| request_line(r))
                .collect::<Vec<_>>(),
            vec!["GET /resource", "POST /relay"],
            "unprotected new access is never replayed"
        );
        let retained_refresh = match &lock_field(&state.session).current {
            Some(Session::OAuth { refresh, .. }) => refresh.clone(),
            _ => panic!("failed protection retains OAuth session"),
        };
        delete_seen.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(lock_field(&store.item).as_deref(), Some(SAVED_OAUTH_RECORD));
        release_delete.send(()).unwrap();
        let cleanup = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(cleanup["credentials"]["issue"], "restore-block-failed");
        assert_eq!(cleanup["credentials"]["cleanupPending"], true);
        assert_eq!(cleanup["credentials"]["remembered"], false);
        assert_eq!(store.delete_calls.load(Ordering::SeqCst), 1);
        assert!(
            lock_field(&store.item).is_none(),
            "cleanup still retires the spent stored record"
        );
        let persistence = lock_field(&state.persistence).clone().unwrap();
        let settled = persistence.gate.clone().lock_owned().await;
        assert_eq!(lock_field(&state.session).epoch, epoch);
        assert!(
            matches!(&lock_field(&state.session).current, Some(Session::OAuth {
            access, expires_at, renew_at, generation:0, timer_enabled:false, ..
        }) if access == "access-1" && (*expires_at, *renew_at) == prior_deadlines)
        );
        let settled_refresh = match &lock_field(&state.session).current {
            Some(Session::OAuth { refresh, .. }) => refresh.clone(),
            _ => panic!("cleanup retains OAuth session"),
        };
        drop(settled);
        assert!(root.is_file());
        std::fs::remove_file(&root).unwrap();
        if retained_refresh.as_deref() != Some("refresh-2")
            || settled_refresh.as_deref() != Some("refresh-2")
        {
            std::net::TcpStream::connect(address).unwrap();
            server.join().unwrap();
            panic!("accepted rotation must retain refresh-2 even when both persistence protections fail: before cleanup={retained_refresh:?}, after cleanup={settled_refresh:?}");
        }
        assert_eq!(
            result,
            Err(JiraFailure::StorageBlockFailed),
            "filesystem protection failure requires storage recovery guidance"
        );
        std::fs::create_dir(&root).unwrap();
        *lock_field(&store.save_fault) = ReplacementSaveFault::None;
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{origin}/resource")).unwrap(),
                &auth,
                "/resource",
                &AtomicBool::new(false)
            )
            .await,
            Ok(json!({"ok":true}))
        );
        let settled = persistence.gate.clone().lock_owned().await;
        assert!(
            matches!(&lock_field(&state.session).current, Some(Session::OAuth {
            access, refresh:Some(refresh), generation:1, attempt:2, timer_enabled:true, ..
        }) if access == "access-3" && refresh == "refresh-3")
        );
        let saved: Value =
            serde_json::from_slice(lock_field(&store.item).as_ref().unwrap()).unwrap();
        assert_eq!(saved["refresh"], "refresh-3");
        assert_eq!(
            lock_field(&requests)
                .iter()
                .map(|r| request_line(r))
                .collect::<Vec<_>>(),
            vec![
                "GET /resource",
                "POST /relay",
                "GET /resource",
                "POST /relay",
                "GET /resource"
            ]
        );
        assert!(
            !persistence.block_path.exists(),
            "verified recovery leaves no restore block"
        );
        assert!(
            matches!(persistence.load_if_unblocked(), Ok(Some(jira_credentials::Saved::OAuth(saved)))
                if saved.cloudid == FIRST_CLOUDID && saved.site == "second.atlassian.net" && saved.refresh == "refresh-3"),
            "restart custody contains the verified latest OAuth grant"
        );
        let recovered =
            serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
        let streamed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let saved_record = lock_field(&store.item).clone();
        let completed_deletes = store.delete_calls.load(Ordering::SeqCst);
        drop(settled);
        for refuse in [false, true] {
            let launch: fn(Box<dyn FnOnce() + Send>) -> std::io::Result<()> = if refuse {
                refuse_delete_worker_launch
            } else {
                |task| {
                    task();
                    Ok(())
                }
            };
            queue_delete_with_launcher(
                state.session.clone(),
                persistence.clone(),
                cleanup_epoch,
                Some(cleanup_generation),
                Some(CredentialIssue::Unavailable),
                launch,
            )
            .await
            .unwrap();
            assert_eq!(
                lock_field(&store.item).as_deref(),
                saved_record.as_deref(),
                "completed stale initial cleanup must preserve the rotated saved grant"
            );
            assert!(
                matches!(persistence.load_if_unblocked(), Ok(Some(jira_credentials::Saved::OAuth(saved)))
                    if saved.cloudid == FIRST_CLOUDID && saved.site == "second.atlassian.net" && saved.refresh == "refresh-3")
            );
            assert!(!persistence.block_path.exists());
            assert_eq!(store.delete_calls.load(Ordering::SeqCst), completed_deletes);
            assert_eq!(
                serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap(),
                recovered,
                "stale cleanup and stale launch refusal cannot change current status"
            );
            assert!(matches!(
                updates.try_recv(),
                Err(std::sync::mpsc::TryRecvError::Empty)
            ));
        }
        std::net::TcpStream::connect(address).unwrap();
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
        for status in [recovered, streamed] {
            assert_eq!(status["credentials"]["remembered"], true);
            assert_eq!(
                status["credentials"]["cleanupPending"], false,
                "verified replacement and cleared block settle the obsolete cleanup obligation"
            );
            assert_eq!(status["credentials"]["issue"], Value::Null);
        }
    }
    for (fault, expected_issue, reject_delete) in [
        (ReplacementSaveFault::Write, "unavailable", false),
        (ReplacementSaveFault::Readback, "readback", false),
        (ReplacementSaveFault::Write, "unavailable", true),
    ] {
        let server = scripted_http_server(vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
                ),
            ),
            ("GET /resource".into(), json_response(401, &json!({}))),
            ("GET /ok".into(), json_response(200, &json!({"ok":true}))),
        ]);
        let fixture_name = if reject_delete {
            "runtime-delete-failure"
        } else {
            expected_issue
        };
        let (state, store, root) = replacement_fixture(fixture_name, ReplacementSaveFault::None);
        *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        *lock_field(&store.save_fault) = fault;
        let (delete_entered, delete_seen) = std::sync::mpsc::channel();
        let (release_delete, held_delete) = std::sync::mpsc::channel();
        *lock_field(&store.held_delete) = Some((delete_entered, held_delete));
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        let cancel = AtomicBool::new(false);
        let result = get_json(
            &client,
            reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
            &auth,
            "/resource",
            &cancel,
        )
        .await;
        assert_eq!(
            result,
            Err(JiraFailure::OauthRenewalAuthFailed),
            "save failure still allows one replay with the new access"
        );
        let warning = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(warning["credentials"]["issue"], expected_issue);
        assert_eq!(warning["credentials"]["remembered"], false);
        assert_eq!(warning["credentials"]["cleanupPending"], true);
        delete_seen.recv_timeout(Duration::from_secs(5)).unwrap();
        let persistence = lock_field(&state.persistence).clone().unwrap();
        assert!(
            persistence.gate.clone().try_lock_owned().is_err(),
            "cleanup retains the persistence gate"
        );
        assert!(root.join("jira-restore-blocked").is_file());
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/ok", server.base)).unwrap(),
                &auth,
                "/ok",
                &cancel
            )
            .await,
            Ok(json!({"ok":true})),
            "published access remains usable while deletion is held"
        );
        assert!(server
            .raw_requests()
            .last()
            .unwrap()
            .to_ascii_lowercase()
            .contains("authorization: bearer access-2\r\n"));
        store.reject_delete.store(reject_delete, Ordering::SeqCst);
        release_delete.send(()).unwrap();
        let cleaned = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let cleanup_issue = if reject_delete {
            "incomplete-forget"
        } else {
            expected_issue
        };
        assert_eq!(cleaned["credentials"]["cleanupPending"], reject_delete);
        assert_eq!(cleaned["credentials"]["remembered"], false);
        assert_eq!(cleaned["credentials"]["issue"], cleanup_issue);
        let completed_cleanup = persistence.gate.clone().lock_owned().await;
        if reject_delete {
            assert_eq!(store.delete_calls.load(Ordering::SeqCst), 1);
            assert_eq!(lock_field(&store.item).as_deref(), Some(SAVED_OAUTH_RECORD));
            assert!(
                persistence.block_path.is_file(),
                "failed deletion preserves restart protection"
            );
        } else {
            assert_eq!(
                cleaned["credentials"]["issue"], expected_issue,
                "successful cleanup preserves the original warning"
            );
            assert!(lock_field(&store.item).is_none());
        }
        drop(completed_cleanup);
        let (renewable, _, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let RequestAuth::OAuth { owner, .. } = &renewable else {
            panic!("failed save retains renewable OAuth")
        };
        for (index, (transient, expected_result, expected_error)) in [
            (
                CredentialIssue::Network,
                "network",
                JiraFailure::OauthRenewalNetwork,
            ),
            (
                CredentialIssue::Unavailable,
                "unavailable",
                JiraFailure::OauthRenewalUnavailable,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let failure = fail_oauth_renewal(owner, epoch, transient);
            assert_eq!(
                serde_json::to_value(failure).unwrap(),
                json!(expected_result)
            );
            assert_eq!(renewal_error(failure), expected_error);
            let cell = lock_field(&state.session);
            assert!(!cell.credentials.remembered);
            assert_eq!(cell.credentials.cleanup_pending, reject_delete);
            let Some(Session::OAuth {
                attempt,
                last_result,
                timer_enabled,
                generation,
                ..
            }) = &cell.current
            else {
                panic!("transient failure must retain OAuth")
            };
            assert_eq!(*attempt, 2 + index as u64);
            assert_eq!(*generation, 1);
            assert!(!timer_enabled);
            assert_eq!(
                serde_json::to_value(last_result).unwrap(),
                json!({"Err":expected_result})
            );
            assert_eq!(
                serde_json::to_value(cell.credentials.issue).unwrap(),
                json!(cleanup_issue),
                "transient renewal failure must not hide the standing save or cleanup warning"
            );
            drop(cell);
            assert!(
                matches!(
                    updates.try_recv(),
                    Err(std::sync::mpsc::TryRecvError::Empty)
                ),
                "retained save warning must not emit a replacement status"
            );
        }
        *lock_field(&store.save_fault) = ReplacementSaveFault::None;
        store.reject_delete.store(false, Ordering::SeqCst);
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
                &auth,
                "/resource",
                &cancel
            )
            .await,
            Err(JiraFailure::OauthRenewalAuthFailed)
        );
        let recovered = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let relays: Vec<_> = server
            .raw_requests()
            .into_iter()
            .filter(|r| request_line(r) == "POST /relay")
            .collect();
        assert_eq!(relays.len(), 2);
        assert_eq!(
            serde_json::from_str::<Value>(relays[1].split_once("\r\n\r\n").unwrap().1).unwrap(),
            json!({"grant_type":"refresh_token","refresh_token":"refresh-2"}),
            "the latest refresh remains in memory after failed persistence"
        );
        assert_eq!(
            lock_field(&store.item).as_deref(),
            Some(ROTATED_OAUTH_RECORD)
        );
        let delayed_gate = persistence.gate.clone().lock_owned().await;
        let snapshot = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
        assert!(!persistence.block_path.exists());
        assert!(
            matches!(persistence.load_if_unblocked(), Ok(Some(jira_credentials::Saved::OAuth(saved)))
            if saved.cloudid == FIRST_CLOUDID && saved.site == "second.atlassian.net" && saved.refresh == "refresh-2")
        );
        for status in [snapshot, recovered] {
            assert_eq!(status["credentials"]["remembered"], true);
            assert_eq!(status["credentials"]["cleanupPending"], false, "verified replacement and block clearing complete the current owner's storage obligation");
            assert_eq!(status["credentials"]["issue"], Value::Null);
        }
        let delayed_initial_save = queue_save(
            state.session.clone(),
            persistence.clone(),
            lock_field(&state.session).epoch,
            Some(0),
            SAVED_OAUTH_RECORD.to_vec(),
        );
        drop(delayed_gate);
        delayed_initial_save.await.unwrap();
        assert_eq!(
            lock_field(&store.item).as_deref(),
            Some(ROTATED_OAUTH_RECORD),
            "a delayed initial-generation save cannot overwrite a later rotation"
        );
        assert!(
            updates.try_recv().is_err(),
            "stale save cannot publish credential status"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    {
        let oversized = "x".repeat(2560);
        let server = scripted_http_server(vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token":"access-2","refresh_token":oversized,"expires_in":3600}),
                ),
            ),
            ("GET /resource".into(), json_response(401, &json!({}))),
            ("GET /ok".into(), json_response(200, &json!({"ok":true}))),
        ]);
        let state = JiraSession::default();
        let store = Arc::new(MemoryStore(Mutex::new(None)));
        let root = oauth_restore_fixture(&state, "runtime-too-large", store.clone(), &server.base);
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        let cancel = AtomicBool::new(false);
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
                &auth,
                "/resource",
                &cancel
            )
            .await,
            Err(JiraFailure::OauthRenewalAuthFailed),
            "oversized external refresh is a persistence failure with in-memory continuity"
        );
        let warning = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(warning["credentials"]["issue"], "too-large");
        assert_eq!(warning["credentials"]["cleanupPending"], true);
        let cleaned = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(cleaned["credentials"]["issue"], "too-large");
        assert_eq!(cleaned["credentials"]["cleanupPending"], false);
        assert!(lock_field(&store.0).is_none());
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/ok", server.base)).unwrap(),
                &auth,
                "/ok",
                &cancel
            )
            .await,
            Ok(json!({"ok":true}))
        );
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
                &auth,
                "/resource",
                &cancel
            )
            .await,
            Err(JiraFailure::OauthRenewalAuthFailed)
        );
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let requests = server.raw_requests();
        let relay = requests
            .iter()
            .filter(|r| request_line(r) == "POST /relay")
            .nth(1)
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(relay.split_once("\r\n\r\n").unwrap().1).unwrap()
                ["refresh_token"],
            oversized,
            "even an unsavable latest refresh is retained in native memory"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    let (save_entered, save_seen) = std::sync::mpsc::channel();
    let (release_save, held_save) = std::sync::mpsc::channel();
    let store = Arc::new(FirstSaveBarrierStore {
        first: AtomicBool::new(true),
        entered: save_entered,
        release: Mutex::new(held_save),
        item: Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec())),
        deletes: std::sync::atomic::AtomicUsize::new(0),
    });
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (arrival, jira_arrived) = std::sync::mpsc::channel();
    let observed_store = store.clone();
    let server = std::thread::spawn(move || {
        let read = |socket: &mut std::net::TcpStream| {
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            String::from_utf8(bytes).unwrap()
        };

        let mut requests = Vec::new();
        while requests.len() < 3 {
            let (mut socket, _) = listener.accept().unwrap();
            let raw = read(&mut socket);
            let response = if request_line(&raw) == "POST /relay" {
                json_response(
                    200,
                    &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
                )
            } else if raw
                .to_ascii_lowercase()
                .contains("authorization: bearer access-2\r\n")
            {
                arrival
                    .send(lock_field(&observed_store.item).clone())
                    .unwrap();
                json_response(200, &json!({"ok":true}))
            } else {
                json_response(401, &json!({}))
            };
            requests.push(raw);
            socket.write_all(response.as_bytes()).unwrap();
        }
        requests
    });
    let state = JiraSession::default();
    let root = oauth_restore_fixture(&state, "runtime-save-order", store.clone(), &origin);
    let persistence = lock_field(&state.persistence).clone().unwrap();
    let session = oauth_session(
        &state,
        FIRST_CLOUDID.into(),
        "second.atlassian.net".into(),
        JiraAccount::default(),
        oauth_tokens(
            &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
            tokio::time::Instant::now(),
        )
        .unwrap(),
    )
    .unwrap();
    commit_restored(&state, persistence, 0, session).await;
    let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    let url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
    let request = tauri::async_runtime::spawn(async move {
        get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
    });
    save_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("runtime rotation enters native save");
    assert_eq!(lock_field(&store.item).as_deref(), Some(SAVED_OAUTH_RECORD));
    assert!(
        matches!(&lock_field(&state.session).current,Some(Session::OAuth { access,.. }) if access=="access-1"),
        "the new access cannot be published while save is held"
    );
    release_save.send(()).unwrap();
    assert_eq!(request.await.unwrap(), Ok(json!({"ok":true})));
    assert_eq!(
        jira_arrived
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .as_deref(),
        Some(ROTATED_OAUTH_RECORD),
        "verified rotated record exists when the new bearer reaches Jira"
    );
    let requests = server.join().unwrap();
    assert_eq!(
        requests.iter().map(|r| request_line(r)).collect::<Vec<_>>(),
        vec!["GET /resource", "POST /relay", "GET /resource"]
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_runtime_caller_drop_preserves_rotated_credentials() {
    for held_stage in ["relay", "gate"] {
        let store = Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let origin = format!("http://{address}");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorder = requests.clone();
        let observed_store = store.clone();
        let (relay_arrived, relay_seen) = std::sync::mpsc::channel();
        let (release_relay, held_relay) = std::sync::mpsc::channel();
        let (response_flushed, flushed) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || 'accept: loop {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                if !request_line_is_text(&bytes) {
                    continue 'accept;
                }
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                return;
            }
            let raw = String::from_utf8(bytes).unwrap();
            let line = request_line(&raw);
            if line == "GET /" {
                let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                continue;
            }
            lock_field(&recorder).push(raw.clone());
            match line.as_str() {
                "POST /relay" => {
                    assert!(raw.contains("refresh-1"));
                    relay_arrived.send(()).unwrap();
                    if held_stage == "relay" {
                        held_relay.recv().unwrap();
                    }
                    let response = json_response(
                        200,
                        &json!({
                            "access_token":"access-2", "refresh_token":"refresh-2", "expires_in":3600
                        }),
                    );
                    // A canceled client can close its transport while the provider rotates.
                    if held_stage == "gate" {
                        socket.write_all(response.as_bytes()).unwrap();
                        socket.flush().unwrap();
                    } else {
                        let _ = socket.write_all(response.as_bytes());
                        let _ = socket.flush();
                    }
                    response_flushed.send(()).unwrap();
                }
                "GET /resource"
                    if raw
                        .to_ascii_lowercase()
                        .contains("authorization: bearer access-1\r\n") =>
                {
                    socket
                        .write_all(json_response(401, &json!({})).as_bytes())
                        .unwrap();
                }
                "GET /resource" => {
                    assert!(raw
                        .to_ascii_lowercase()
                        .contains("authorization: bearer access-2\r\n"));
                    assert_eq!(
                        lock_field(&observed_store.0).as_deref(),
                        Some(ROTATED_OAUTH_RECORD)
                    );
                    socket
                        .write_all(json_response(200, &json!({"ok":true})).as_bytes())
                        .unwrap();
                }
                _ => panic!("unexpected synthetic request: {line}"),
            }
        });
        let state = JiraSession::default();
        let root = oauth_restore_fixture(
            &state,
            &format!("caller-drop-{held_stage}"),
            store.clone(),
            &origin,
        );
        let persistence = lock_field(&state.persistence).clone().unwrap();
        let (observer, updates) = test_status_channel();
        lock_field(&state.session).observer = Some(observer);
        let session = oauth_session(
            &state,
            FIRST_CLOUDID.into(),
            "second.atlassian.net".into(),
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1", "refresh_token":"refresh-1", "expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .unwrap();
        commit_restored(&state, persistence.clone(), 0, session).await;
        assert_eq!(
            updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["remembered"],
            true
        );
        let (auth, client, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let RequestAuth::OAuth { owner, .. } = &auth else {
            panic!("renewable fixture")
        };
        assert!(matches!(
            fail_oauth_renewal(owner, epoch, CredentialIssue::Network),
            CredentialIssue::Network
        ));
        assert_eq!(
            updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["issue"],
            "network"
        );
        let held_gate = if held_stage == "gate" {
            Some(persistence.gate.clone().lock_owned().await)
        } else {
            None
        };
        let url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
        let request = tauri::async_runtime::spawn(async move {
            get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
        });
        relay_seen.recv_timeout(Duration::from_secs(5)).unwrap();
        if held_stage == "gate" {
            flushed.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(lock_field(&store.0).as_deref(), Some(SAVED_OAUTH_RECORD));
        }
        request.abort();
        assert!(tokio::time::timeout(Duration::from_secs(5), request)
            .await
            .expect("aborted request must settle while rotation is held")
            .is_err());
        if held_stage == "relay" {
            release_relay.send(()).unwrap();
            flushed.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        drop(held_gate);
        let published = match updates.recv_timeout(Duration::from_secs(5)) {
            Ok(status) => status,
            Err(error) => {
                std::net::TcpStream::connect(address).unwrap();
                server.join().unwrap();
                std::fs::remove_dir_all(&root).unwrap();
                panic!("aborting a request must not discard the provider's rotated refresh pair: {error}");
            }
        };
        assert_eq!(published["credentials"]["issue"], Value::Null);
        assert_eq!(published["credentials"]["remembered"], true);
        let settled = persistence.gate.clone().lock_owned().await;
        assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
        assert!(
            matches!(&lock_field(&state.session).current, Some(Session::OAuth {
            access, refresh:Some(refresh), generation:1, timer_enabled:true, ..
        }) if access == "access-2" && refresh == "refresh-2")
        );
        assert_eq!(
            lock_field(&requests).len(),
            2,
            "the canceled request never replays"
        );
        drop(settled);
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{origin}/resource")).unwrap(),
                &auth,
                "/resource",
                &AtomicBool::new(false)
            )
            .await,
            Ok(json!({"ok":true}))
        );
        assert_eq!(
            lock_field(&requests)
                .iter()
                .map(|r| request_line(r))
                .collect::<Vec<_>>(),
            vec!["GET /resource", "POST /relay", "GET /resource"]
        );
        std::net::TcpStream::connect(address).unwrap();
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}

// The relay stage of `oauth_runtime_caller_drop_preserves_rotated_credentials`, after a finished
// startup: a remembered OAuth session whose next request meets a 401 and renews through a relay
// that answers once released.
struct HeldRelay {
    state: JiraSession,
    store: Arc<MemoryStore>,
    root: std::path::PathBuf,
    origin: String,
    address: std::net::SocketAddr,
    relay_seen: std::sync::mpsc::Receiver<()>,
    release_relay: std::sync::mpsc::Sender<()>,
    server: Option<std::thread::JoinHandle<()>>,
}

impl HeldRelay {
    async fn start(label: &str) -> Self {
        let store = Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let origin = format!("http://{address}");
        let observed_store = store.clone();
        let (relay_arrived, relay_seen) = std::sync::mpsc::channel();
        let (release_relay, held_relay) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || 'accept: loop {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
                if !request_line_is_text(&bytes) {
                    continue 'accept;
                }
                let text = String::from_utf8_lossy(&bytes);
                if let Some(end) = text.find("\r\n\r\n") {
                    let declared = text[..end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if bytes.len() - end - 4 >= declared {
                        break;
                    }
                }
            }
            if bytes.is_empty() {
                return;
            }
            let raw = String::from_utf8(bytes).unwrap();
            let line = request_line(&raw);
            if line == "GET /" {
                let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
                continue;
            }
            match line.as_str() {
                "POST /relay" => {
                    assert!(raw.contains("refresh-1"));
                    relay_arrived.send(()).unwrap();
                    held_relay.recv().unwrap();
                    let response = json_response(
                        200,
                        &json!({
                            "access_token":"access-2", "refresh_token":"refresh-2", "expires_in":3600
                        }),
                    );
                    let _ = socket.write_all(response.as_bytes());
                    let _ = socket.flush();
                }
                "GET /resource"
                    if raw
                        .to_ascii_lowercase()
                        .contains("authorization: bearer access-1\r\n") =>
                {
                    socket
                        .write_all(json_response(401, &json!({})).as_bytes())
                        .unwrap();
                }
                "GET /resource" => {
                    assert!(raw
                        .to_ascii_lowercase()
                        .contains("authorization: bearer access-2\r\n"));
                    assert_eq!(
                        lock_field(&observed_store.0).as_deref(),
                        Some(ROTATED_OAUTH_RECORD)
                    );
                    socket
                        .write_all(json_response(200, &json!({"ok":true})).as_bytes())
                        .unwrap();
                }
                _ => panic!("unexpected synthetic request: {line}"),
            }
        });
        let state = JiraSession::default();
        let root = oauth_restore_fixture(&state, label, store.clone(), &origin);
        let persistence = lock_field(&state.persistence).clone().unwrap();
        let session = oauth_session(
            &state,
            FIRST_CLOUDID.into(),
            "second.atlassian.net".into(),
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1", "refresh_token":"refresh-1", "expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .unwrap();
        commit_restored(&state, persistence, 0, session).await;
        let (auth, _, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let RequestAuth::OAuth { owner, .. } = &auth else {
            panic!("renewable fixture")
        };
        assert!(matches!(
            fail_oauth_renewal(owner, epoch, CredentialIssue::Network),
            CredentialIssue::Network
        ));
        // The fixture installs the session without a restore; a finished startup leaves this set.
        lock_field(&state.session).restore_attempted = true;
        Self {
            state,
            store,
            root,
            origin,
            address,
            relay_seen,
            release_relay,
            server: Some(server),
        }
    }

    fn request(&self) -> tauri::async_runtime::JoinHandle<Result<Value, JiraFailure>> {
        let (auth, client, _, _) = resolve_session(&self.state, "second.atlassian.net").unwrap();
        let url = reqwest::Url::parse(&format!("{}/resource", self.origin)).unwrap();
        tauri::async_runtime::spawn(async move {
            get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
        })
    }
}

// Stops the relay's server thread, which waits in accept or on a held relay answer, and removes the
// scratch folder, whether the test ends or an assertion unwinds.
impl Drop for HeldRelay {
    fn drop(&mut self) {
        let _ = self.release_relay.send(());
        let _ = std::net::TcpStream::connect(self.address);
        if let Some(server) = self.server.take() {
            let joined = server.join();
            if !std::thread::panicking() {
                joined.unwrap();
            }
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test]
async fn credential_writes_hold_waits_for_an_inflight_renewal() {
    let relay = HeldRelay::start("hold-inflight").await;
    let request = relay.request();
    relay
        .relay_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("the request renews through the relay");
    let store = &relay.store;
    let mut hold = Box::pin(
        relay
            .state
            .with_credential_writes_held(Duration::from_secs(120), move || async move {
                lock_field(&store.0).clone()
            }),
    );
    assert!(futures_util::poll!(&mut hold).is_pending());
    relay.release_relay.send(()).unwrap();
    assert_eq!(hold.await, Some(Some(ROTATED_OAUTH_RECORD.to_vec())));
    assert_eq!(request.await.unwrap(), Ok(json!({"ok":true})));
}

#[tokio::test]
async fn credential_writes_hold_blocks_a_new_renewal_until_released() {
    let relay = HeldRelay::start("hold-blocks").await;
    // A send buffers, so the relay answers as soon as it is asked.
    relay.release_relay.send(()).unwrap();
    let (auth, _, _, _) = resolve_session(&relay.state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = auth else {
        panic!("renewable fixture")
    };
    assert_eq!(
        relay
            .state
            .with_credential_writes_held(Duration::from_secs(120), move || async move {
                owner.gate.try_lock().is_err()
            })
            .await,
        Some(true)
    );
    let request = relay.request();
    relay
        .relay_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("a renewal runs once the hold is released");
    assert_eq!(request.await.unwrap(), Ok(json!({"ok":true})));
    assert_eq!(
        lock_field(&relay.store.0).as_deref(),
        Some(ROTATED_OAUTH_RECORD)
    );
}

#[tokio::test]
async fn oauth_runtime_disconnect_and_replacement_fence_every_commit() {
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
            ),
        ),
        ("GET /resource".into(), json_response(401, &json!({}))),
        ("GET /ok".into(), json_response(200, &json!({"ok":true}))),
    ]);
    let state = JiraSession::default();
    let store = Arc::new(MemoryStore(Mutex::new(None)));
    let root = oauth_restore_fixture(&state, "retired-attempt", store.clone(), &server.base);
    let (observer, updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, observer);
    let candidate = SiteCandidate {
        cloudid: FIRST_CLOUDID.into(),
        site_url: "second.atlassian.net".into(),
        name: "Second".into(),
    };
    install_oauth(
        &state,
        mine,
        &candidate,
        JiraAccount::default(),
        oauth_tokens(
            &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
            tokio::time::Instant::now(),
        )
        .unwrap(),
    )
    .await
    .unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    let (old_auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    // A newer attempt that fails still leaves the previous access usable, but never its refresh.
    begin_credential_attempt(&state, test_status_channel().0);
    let cancel = AtomicBool::new(false);
    let resource = reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap();
    assert_eq!(
        get_json(&client, resource.clone(), &old_auth, "/resource", &cancel).await,
        Err(JiraFailure::Superseded)
    );
    let (retired_auth, _, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    assert_eq!(
        get_json(
            &client,
            reqwest::Url::parse(&format!("{}/ok", server.base)).unwrap(),
            &retired_auth,
            "/ok",
            &cancel
        )
        .await,
        Ok(json!({"ok":true}))
    );
    assert_eq!(
        get_json(
            &client,
            resource.clone(),
            &retired_auth,
            "/resource",
            &cancel
        )
        .await,
        Err(JiraFailure::Superseded),
        "a failed newer attempt cannot re-spend the previous owner's refresh"
    );
    assert!(!server.request_lines().iter().any(|r| r == "POST /relay"));
    if let Some(Session::OAuth { expires_at, .. }) = &mut lock_field(&state.session).current {
        *expires_at = tokio::time::Instant::now() - Duration::from_secs(1);
    }
    let retained_epoch = lock_field(&state.session).epoch;
    let prior_requests = server.request_lines().len();
    assert_eq!(
        get_json(&client, resource, &retired_auth, "/resource", &cancel).await,
        Err(JiraFailure::OauthRenewalAuthFailed)
    );
    assert_eq!(
        server.request_lines().len(),
        prior_requests,
        "expired retired owner performs no transmission"
    );
    assert_eq!(lock_field(&state.session).epoch, retained_epoch);
    assert!(
        matches!(&lock_field(&state.session).current, Some(Session::OAuth { access, refresh:Some(refresh), .. }) if access == "access-1" && refresh == "refresh-1")
    );
    assert_eq!(lock_field(&store.0).as_deref(), Some(SAVED_OAUTH_RECORD));
    std::fs::remove_dir_all(root).unwrap();
    {
        let server = scripted_http_server(vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({
                        "access_token":"access-2", "refresh_token":"refresh-2", "expires_in":3600
                    }),
                ),
            ),
            ("GET /resource".into(), json_response(401, &json!({}))),
            ("GET /ok".into(), json_response(200, &json!({"ok":true}))),
        ]);
        let (save_entered, save_seen) = std::sync::mpsc::channel();
        let (release_save, held_save) = std::sync::mpsc::channel();
        let store = Arc::new(FirstSaveBarrierStore {
            first: AtomicBool::new(true),
            entered: save_entered,
            release: Mutex::new(held_save),
            item: Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec())),
            deletes: std::sync::atomic::AtomicUsize::new(0),
        });
        let state = JiraSession::default();
        let root = oauth_restore_fixture(
            &state,
            "runtime-failed-replacement-save",
            store.clone(),
            &server.base,
        );
        let persistence = lock_field(&state.persistence).clone().unwrap();
        let (original_observer, original_updates) = test_status_channel();
        lock_field(&state.session).observer = Some(original_observer);
        let session = oauth_session(
            &state,
            FIRST_CLOUDID.into(),
            "second.atlassian.net".into(),
            JiraAccount::default(),
            oauth_tokens(
                &json!({
                    "access_token":"access-1", "refresh_token":"refresh-1", "expires_in":3600
                }),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .unwrap();
        commit_restored(&state, persistence.clone(), 0, session).await;
        assert_eq!(
            original_updates
                .recv_timeout(Duration::from_secs(5))
                .unwrap()["credentials"]["remembered"],
            true
        );
        let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        let url = reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap();
        let request = tauri::async_runtime::spawn(async move {
            get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
        });
        save_seen
            .recv_timeout(Duration::from_secs(5))
            .expect("rotation reaches native save before the newer attempt");
        assert_eq!(lock_field(&store.item).as_deref(), Some(SAVED_OAUTH_RECORD));
        *lock_field(&state.myself_for_test) =
            Some(Arc::new(|_, _, _| Err(JiraFailure::AuthFailed)));
        let (retained_observer, retained_updates) = test_status_channel();
        let failed_epoch = begin_credential_attempt(&state, retained_observer);
        assert_eq!(
            authenticate_basic(
                &state,
                "first.atlassian.net",
                "a@example.test",
                "refused-basic"
            )
            .await,
            Err(JiraFailure::AuthFailed),
            "the newer attempt fails without installing or queueing another save/delete"
        );
        release_save.send(()).unwrap();
        assert_eq!(request.await.unwrap(), Err(JiraFailure::Superseded));
        let settled = persistence.gate.clone().lock_owned().await;
        let saved = lock_field(&store.item).clone();
        assert!(saved.is_none(), "a canceled rotation written during a failed newer sign-in must be retired before the worker completes");
        assert!(
            matches!(persistence.load_if_unblocked(), Ok(None)),
            "restart cannot restore the canceled grant"
        );
        assert_eq!(store.deletes.load(Ordering::SeqCst), 1);
        assert_eq!(lock_field(&state.session).epoch, failed_epoch);
        assert!(
            matches!(&lock_field(&state.session).current, Some(Session::OAuth {
            access, refresh:Some(refresh), generation:0, renewal:Some(owner), ..
        }) if access == "access-1" && refresh == "refresh-1" && owner.retired.load(Ordering::SeqCst))
        );
        let pending = retained_updates
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        assert_eq!(pending["credentials"]["remembered"], false);
        assert_eq!(pending["credentials"]["cleanupPending"], true);
        assert_eq!(pending["credentials"]["issue"], "interrupted");
        let terminal = retained_updates
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        assert_eq!(terminal["connected"], true);
        assert_eq!(terminal["credentials"]["remembered"], false);
        assert_eq!(terminal["credentials"]["savePending"], false);
        assert_eq!(terminal["credentials"]["cleanupPending"], false);
        assert_eq!(terminal["credentials"]["issue"], "interrupted");
        assert!(
            original_updates.try_recv().is_err(),
            "the canceled worker cannot notify the old observer"
        );
        assert_eq!(
            server.request_lines(),
            vec!["GET /resource", "POST /relay"],
            "canceled rotation cannot replay"
        );
        drop(settled);
        let (retired_auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
        assert_eq!(
            get_json(
                &client,
                reqwest::Url::parse(&format!("{}/ok", server.base)).unwrap(),
                &retired_auth,
                "/ok",
                &AtomicBool::new(false)
            )
            .await
            .unwrap(),
            json!({"ok":true})
        );
        assert!(server
            .raw_requests()
            .last()
            .unwrap()
            .to_ascii_lowercase()
            .contains("authorization: bearer access-1\r\n"));
        assert_eq!(
            server
                .request_lines()
                .iter()
                .filter(|line| *line == "POST /relay")
                .count(),
            1
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    for replace in [false, true] {
        for held_stage in ["relay", "save"] {
            let (save_entered, save_seen) = std::sync::mpsc::channel();
            let (release_save, held_save) = std::sync::mpsc::channel();
            let store = Arc::new(FirstSaveBarrierStore {
                first: AtomicBool::new(held_stage == "save"),
                entered: save_entered,
                release: Mutex::new(held_save),
                item: Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec())),
                deletes: std::sync::atomic::AtomicUsize::new(0),
            });
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
            let (relay_arrived, relay_seen) = std::sync::mpsc::channel();
            let (release_relay, held_relay) = std::sync::mpsc::channel();
            let server = std::thread::spawn(move || {
                let read = |socket: &mut std::net::TcpStream| {
                    socket
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut bytes = Vec::new();
                    let mut buf = [0_u8; 4096];
                    while let Ok(n) = socket.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        bytes.extend_from_slice(&buf[..n]);
                        let text = String::from_utf8_lossy(&bytes);
                        if let Some(end) = text.find("\r\n\r\n") {
                            let declared = text[..end]
                                .lines()
                                .find_map(|l| {
                                    l.to_ascii_lowercase()
                                        .strip_prefix("content-length:")
                                        .and_then(|v| v.trim().parse::<usize>().ok())
                                })
                                .unwrap_or(0);
                            if bytes.len() - end - 4 >= declared {
                                break;
                            }
                        }
                    }
                    String::from_utf8(bytes).unwrap()
                };

                let mut requests = Vec::new();
                for _ in 0..2 {
                    let (mut socket, _) = listener.accept().unwrap();
                    let raw = read(&mut socket);
                    let response = if request_line(&raw) == "POST /relay" {
                        relay_arrived.send(()).unwrap();
                        if held_stage == "relay" {
                            held_relay.recv().unwrap();
                        }
                        json_response(
                            200,
                            &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
                        )
                    } else {
                        json_response(401, &json!({}))
                    };
                    requests.push(raw);
                    socket.write_all(response.as_bytes()).unwrap();
                }
                requests
            });
            let state = JiraSession::default();
            let root = oauth_restore_fixture(
                &state,
                &format!("runtime-race-{replace}-{held_stage}"),
                store.clone(),
                &origin,
            );
            let persistence = lock_field(&state.persistence).clone().unwrap();
            let (original_observer, original_updates) = test_status_channel();
            lock_field(&state.session).observer = Some(original_observer);
            let session=oauth_session(&state,FIRST_CLOUDID.into(),"second.atlassian.net".into(), JiraAccount::default(),oauth_tokens(&json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),tokio::time::Instant::now()).unwrap()).unwrap();
            commit_restored(&state, persistence, 0, session).await;
            original_updates
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
            let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
            let url = reqwest::Url::parse(&format!("{origin}/resource")).unwrap();
            let request = tauri::async_runtime::spawn(async move {
                get_json(&client, url, &auth, "/resource", &AtomicBool::new(false)).await
            });
            relay_seen.recv_timeout(Duration::from_secs(5)).unwrap();
            if held_stage == "save" {
                save_seen.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            let (observer, updates) = test_status_channel();
            if replace {
                let mine = begin_credential_attempt(&state, observer);
                let session = Session::Basic {
                    site: "first.atlassian.net".into(),
                    email: "a@example.test".into(),
                    token: "synthetic-a".into(),
                    account: JiraAccount::default(),
                };
                let bytes = jira_credentials::encode_record(
                    "first.atlassian.net".into(),
                    "a@example.test".into(),
                    "synthetic-a".into(),
                );
                install_session(&state, mine, session, Some(bytes))
                    .await
                    .unwrap();
                let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
                assert_eq!(installed["method"], "basic");
            } else {
                let disconnected = disconnect_session(&state, observer).await.unwrap();
                assert!(
                    !disconnected.connected,
                    "memory revocation cannot wait on held renewal"
                );
            }
            if held_stage == "relay" {
                release_relay.send(()).unwrap();
            } else {
                release_save.send(()).unwrap();
            }
            assert_eq!(
                request.await.unwrap(),
                Err(JiraFailure::Superseded),
                "{held_stage}, replacement={replace}"
            );
            let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            if replace {
                assert_eq!(terminal["credentials"]["remembered"], true);
                let bytes = lock_field(&store.item).clone().unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&bytes).unwrap(),
                    json!({"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"})
                );
                assert!(
                    matches!(&lock_field(&state.session).current,Some(Session::Basic {token,..}) if token=="synthetic-a")
                );
            } else {
                assert_eq!(terminal["credentials"]["cleanupPending"], false);
                assert!(lock_field(&store.item).is_none());
                assert!(lock_field(&state.session).current.is_none());
            }
            assert!(
                original_updates.try_recv().is_err(),
                "canceled renewal cannot publish to the prior observer"
            );
            assert_eq!(
                server.join().unwrap().len(),
                2,
                "a canceled renewal never replays"
            );
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}

#[tokio::test]
async fn oauth_refresh_refuses_relay_redirect() {
    let destination = scripted_http_server(vec![]);
    let relay = scripted_http_server(vec![(
        "POST /relay".into(),
        format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {}/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            destination.base
        ),
    )]);
    let root = crate::test_support::TempDir::new("jira-refresh-redirect");
    let state = JiraSession::default();
    *lock_field(&state.oauth_origin_for_test) = Some(relay.base.clone());
    *lock_field(&state.persistence) = Some(Arc::new(JiraPersistence {
        store: Arc::new(MemoryStore(Mutex::new(None))),
        block_path: root.0.join("jira-restore-blocked"),
        gate: Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let session = oauth_session(
        &state,
        FIRST_CLOUDID.into(),
        "second.atlassian.net".into(),
        JiraAccount::default(),
        oauth_tokens(
            &json!({
                "access_token": "synthetic-access",
                "refresh_token": "synthetic-refresh",
                "expires_in": 3600
            }),
            tokio::time::Instant::now(),
        )
        .unwrap(),
    )
    .unwrap();
    let Session::OAuth {
        renewal: Some(owner),
        ..
    } = &session
    else {
        panic!("renewable fixture expected");
    };
    let owner = owner.clone();
    lock_field(&state.session).current = Some(session);

    let result = renew_oauth(&owner, 0, 0, 0).await;
    assert!(
        matches!(result, Err(CredentialIssue::Network)),
        "{result:?}"
    );
    assert_eq!(relay.request_lines(), ["POST /relay"]);
    let requests = relay.raw_requests();
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({"grant_type": "refresh_token", "refresh_token": "synthetic-refresh"}),
    );
    assert!(destination.request_lines().is_empty());
}

#[tokio::test]
async fn oauth_runtime_distinguishes_rejection_network_and_malformed_expiry() {
    for (label, response, rejected) in [
        (
            "400",
            json_response(400, &json!({"error":"synthetic-secret-body"})),
            true,
        ),
        (
            "401",
            json_response(401, &json!({"error":"synthetic-secret-body"})),
            true,
        ),
        (
            "403",
            json_response(403, &json!({"error":"synthetic-secret-body"})),
            true,
        ),
        (
            "502",
            json_response(502, &json!({"error":"synthetic-secret-body"})),
            false,
        ),
        (
            "malformed-expiry",
            json_response(
                200,
                &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":0}),
            ),
            false,
        ),
    ] {
        let server = scripted_http_server(vec![
            ("POST /relay".into(), response),
            ("GET /resource".into(), json_response(401, &json!({}))),
        ]);
        let state = JiraSession::default();
        let store = Arc::new(MemoryStore(Mutex::new(None)));
        let root = oauth_restore_fixture(&state, label, store.clone(), &server.base);
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let candidate = SiteCandidate {
            cloudid: FIRST_CLOUDID.into(),
            site_url: "second.atlassian.net".into(),
            name: "Second".into(),
        };
        install_oauth(
            &state,
            mine,
            &candidate,
            JiraAccount::default(),
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
                tokio::time::Instant::now(),
            )
            .unwrap(),
        )
        .await
        .unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        updates.recv_timeout(Duration::from_secs(5)).unwrap();
        let (auth, client, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
        let result = get_json(
            &client,
            reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
            &auth,
            "/resource",
            &AtomicBool::new(false),
        )
        .await;
        assert_eq!(
            result,
            Err(if rejected {
                JiraFailure::OauthRenewalAuthFailed
            } else {
                JiraFailure::OauthRenewalNetwork
            })
        );
        let status = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
        assert_eq!(status["connected"], !rejected, "{label}");
        assert_eq!(
            status["credentials"]["issue"],
            if rejected { "auth-failed" } else { "network" },
            "{label}"
        );
        if rejected {
            assert_eq!(status["method"], "oauth", "{label}");
        }
        assert_eq!(status["credentials"]["remembered"], !rejected);
        assert_eq!(
            lock_field(&state.session).epoch,
            epoch + u64::from(rejected)
        );
        assert_eq!(
            lock_field(&store.0).as_deref(),
            Some(SAVED_OAUTH_RECORD),
            "failed exchange retains the saved record"
        );
        let streamed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(streamed, status);
        assert_eq!(server.request_lines(), vec!["GET /resource", "POST /relay"]);
        if !rejected {
            let cell = lock_field(&state.session);
            assert!(
                matches!(&cell.current,Some(Session::OAuth { access,refresh:Some(refresh),timer_enabled:false,.. }) if access=="access-1" && refresh=="refresh-1")
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    let received = tokio::time::Instant::now();
    let valid = oauth_tokens(
        &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":120}),
        received,
    )
    .unwrap();
    assert_eq!(valid.expires_at - received, Duration::from_secs(120));
    assert_eq!(valid.renew_at - received, Duration::from_secs(108));
    for expiry in [
        Value::Null,
        json!("120"),
        json!(1.5),
        json!(0),
        json!(-1),
        json!(u64::MAX),
    ] {
        assert_eq!(
            oauth_tokens(
                &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":expiry}),
                received
            )
            .err(),
            Some(JiraFailure::TokenSwapBadjson)
        );
    }
    assert_eq!(
        oauth_tokens(
            &json!({"access_token":"access-1","refresh_token":"refresh-1"}),
            received
        )
        .err(),
        Some(JiraFailure::TokenSwapBadjson)
    );
    for token in ["", "bad\nheader", "bad\u{007f}header"] {
        assert!(oauth_tokens(
            &json!({"access_token":token,"refresh_token":"refresh-1","expires_in":120}),
            received
        )
        .is_err());
        assert!(oauth_tokens(
            &json!({"access_token":"access-1","refresh_token":token,"expires_in":120}),
            received
        )
        .is_err());
    }
}

#[tokio::test]
async fn oauth_runtime_never_discloses_credentials() {
    if std::env::var_os("FLOWGAUGE_1668_LOG_CHILD").is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "jira::renewal::tests::oauth_runtime_never_discloses_credentials",
                "--nocapture",
                "--color",
                "never",
            ])
            .env("FLOWGAUGE_1668_LOG_CHILD", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "isolated runtime credential log observer failed:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.lines().any(|line| line == "running 1 test"),
            "isolated runtime credential log observer must run exactly one test:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.lines().any(|line| line
                .starts_with("test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; ")),
            "isolated runtime credential log observer must pass exactly one test:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let capture = ProcessLogCapture::start();
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"runtime-access-2","refresh_token":"runtime-refresh-2","expires_in":3600}),
            ),
        ),
        (
            "GET /resource".into(),
            json_response(401, &json!({"private":"runtime-refresh-2"})),
        ),
    ]);
    let state = JiraSession::default();
    let store = Arc::new(LoggingMemoryStore(Mutex::new(None)));
    let root = oauth_restore_fixture(&state, "runtime-secrets", store.clone(), &server.base);
    let (observer, updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, observer);
    let candidate = SiteCandidate {
        cloudid: FIRST_CLOUDID.into(),
        site_url: "second.atlassian.net".into(),
        name: "Second".into(),
    };
    install_oauth(&state,mine,&candidate, JiraAccount::default(),oauth_tokens(&json!({"access_token":"runtime-access-1","refresh_token":"runtime-refresh-1","expires_in":3600}),tokio::time::Instant::now()).unwrap()).await.unwrap();
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    let saved = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    let (auth, client, _, _) = resolve_session(&state, "second.atlassian.net").unwrap();
    let result = get_json(
        &client,
        reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
        &auth,
        "/resource",
        &AtomicBool::new(false),
    )
    .await;
    assert_eq!(result, Err(JiraFailure::OauthRenewalAuthFailed));
    assert_eq!(
        server.request_lines(),
        vec!["GET /resource", "POST /relay", "GET /resource"],
        "positive renewal must precede the privacy assertions"
    );
    assert!(server.raw_requests()[2]
        .to_ascii_lowercase()
        .contains("authorization: bearer runtime-access-2\r\n"));
    let lines = capture.lines();
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.as_str() == "credential-worker: save")
            .count(),
        2,
        "the isolated logger sees the actual runtime worker save"
    );
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.as_str() == "credential-worker: load")
            .count(),
        2,
        "both saves had verified native readback"
    );
    let log = lines.join("\n");
    let diagnostics = tail_str(&log, DIAGNOSTICS_TAIL_BYTES);
    let current = serde_json::to_string(&session_snapshot(&lock_field(&state.session))).unwrap();
    let errors = result.unwrap_err().to_string();
    for secret in [
        "runtime-access-1",
        "runtime-access-2",
        "runtime-refresh-1",
        "runtime-refresh-2",
        FIRST_CLOUDID,
    ] {
        for wire in [
            installed.to_string(),
            saved.to_string(),
            current.clone(),
            errors.clone(),
            log.clone(),
            diagnostics.clone(),
        ] {
            assert!(
                !wire.contains(secret),
                "runtime status/error/log/diagnostics disclosed a synthetic credential"
            );
        }
        for entry in std::fs::read_dir(&root).unwrap() {
            let bytes = std::fs::read(entry.unwrap().path()).unwrap();
            assert!(
                !String::from_utf8_lossy(&bytes).contains(secret),
                "ordinary fixture file disclosed a synthetic credential"
            );
        }
    }
    assert!(
        updates.try_recv().is_err(),
        "successful rotation without a credential-status change emits no startup-like status"
    );
    let stored = lock_field(&store.0).clone().unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&stored).unwrap()["refresh"],
        "runtime-refresh-2"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_runtime_worker_launch_failure_does_not_spend_refresh() {
    fn refused(_task: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
        Err(std::io::Error::other("synthetic worker launch refusal"))
    }
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token":"access-2","refresh_token":"refresh-2","expires_in":3600}),
            ),
        ),
        ("GET /resource".into(), json_response(401, &json!({}))),
    ]);
    let state = JiraSession::default();
    let store = Arc::new(MemoryStore(Mutex::new(None)));
    let root = oauth_restore_fixture(
        &state,
        "runtime-launch-refusal",
        store.clone(),
        &server.base,
    );
    let (observer, updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, observer);
    let candidate = SiteCandidate {
        cloudid: FIRST_CLOUDID.into(),
        site_url: "second.atlassian.net".into(),
        name: "Second".into(),
    };
    install_oauth(
        &state,
        mine,
        &candidate,
        JiraAccount::default(),
        oauth_tokens(
            &json!({"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}),
            tokio::time::Instant::now(),
        )
        .unwrap(),
    )
    .await
    .unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    updates.recv_timeout(Duration::from_secs(5)).unwrap();
    let (auth, client, _, epoch) = resolve_session(&state, "second.atlassian.net").unwrap();
    let RequestAuth::OAuth { owner, .. } = &auth else {
        panic!("renewable context expected")
    };
    let result = renew_oauth_with_launcher(owner, epoch, 0, 0, refused).await;
    assert!(matches!(result, Err(CredentialIssue::Unavailable)));
    assert_eq!(
        server.request_lines().len(),
        0,
        "a fallible worker launch must succeed before spending the refresh token"
    );
    assert_eq!(
        renewal_error(CredentialIssue::Unavailable),
        JiraFailure::OauthRenewalUnavailable
    );
    let status = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(status["credentials"]["remembered"], true);
    assert_eq!(status["credentials"]["issue"], "unavailable");
    assert_eq!(status["credentials"]["cleanupPending"], false);
    assert!(!root.join("jira-restore-blocked").exists());
    assert_eq!(lock_field(&store.0).as_deref(), Some(SAVED_OAUTH_RECORD));
    assert!(
        matches!(&lock_field(&state.session).current,Some(Session::OAuth {access,refresh:Some(refresh),generation:0,attempt:1,timer_enabled:false,..}) if access=="access-1" && refresh=="refresh-1")
    );
    assert_eq!(
        get_json(
            &client,
            reqwest::Url::parse(&format!("{}/resource", server.base)).unwrap(),
            &auth,
            "/resource",
            &AtomicBool::new(false)
        )
        .await,
        Err(JiraFailure::OauthRenewalAuthFailed)
    );
    let restored = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(restored["credentials"]["remembered"], true);
    assert_eq!(restored["credentials"]["issue"], Value::Null);
    let requests = server.raw_requests();
    assert_eq!(
        requests
            .iter()
            .filter(|r| request_line(r) == "POST /relay")
            .count(),
        1
    );
    let grant = requests
        .iter()
        .find(|r| request_line(r) == "POST /relay")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(grant.split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({"grant_type":"refresh_token","refresh_token":"refresh-1"}),
        "later real renewal spends the unchanged original refresh"
    );
    assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_restart_restores_through_the_relay_and_stores_the_rotated_token() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (
            myself.clone(),
            json_response(200, &json!({"displayName": "Synthetic User"})),
        ),
    ]);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let fresh = JiraSession::default();
    let root = oauth_restore_fixture(&fresh, "restart", store.clone(), &server.base);
    let (observer, updates) = test_status_channel();
    lock_field(&fresh.session).observer = Some(observer);
    restore_saved_once(&fresh).await;
    let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pending["connected"], false);
    assert_eq!(pending["credentials"]["restorePending"], true);
    let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(terminal["connected"], true);
    assert_eq!(terminal["site"], "second.atlassian.net");
    assert_eq!(terminal["method"], "oauth");
    assert_eq!(terminal["credentials"]["remembered"], true);
    assert_eq!(terminal["credentials"]["restorePending"], false);
    assert_eq!(terminal["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(
        lock_field(&store.0).as_deref(),
        Some(ROTATED_OAUTH_RECORD),
        "the rotated refresh token replaces the stored one"
    );
    match lock_field(&fresh.session).current.as_ref() {
        Some(Session::OAuth {
            cloudid,
            access,
            site_url,
            ..
        }) => assert_eq!(
            (cloudid.as_str(), access.as_str(), site_url.as_str()),
            (FIRST_CLOUDID, "access-2", "second.atlassian.net")
        ),
        _ => panic!("a fresh process must restore the saved Connect with Jira session"),
    }
    let requests = server.raw_requests();
    assert_eq!(
        server.request_lines(),
        vec!["POST /relay".to_string(), myself]
    );
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({"grant_type": "refresh_token", "refresh_token": "refresh-1"}),
        "the relay receives exactly the refresh grant"
    );
    assert!(
        requests[1]
            .to_ascii_lowercase()
            .contains("authorization: bearer access-2\r\n"),
        "Jira is asked with the new access token"
    );
    for line in server.request_lines() {
        for token in ["refresh-1", "refresh-2", "access-2"] {
            assert!(!line.contains(token), "a URL must not carry {token}");
        }
    }
    for status in [&pending, &terminal] {
        let wire = status.to_string();
        for secret in ["refresh-1", "refresh-2", "access-2", FIRST_CLOUDID] {
            assert!(!wire.contains(secret), "a status must not carry {secret}");
        }
    }
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

// The listener holds Jira's answer, so the store is read at the moment Jira is asked: a save
// that ran only after /myself would still show the old token there.
#[tokio::test]
async fn rotated_refresh_token_is_stored_before_jira_is_asked() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let (server, jira_asked, release) = scripted_http_server_holding(
        vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
                ),
            ),
            (myself.clone(), json_response(403, &json!({}))),
        ],
        &myself,
    );
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let state = std::sync::Arc::new(JiraSession::default());
    let root = oauth_restore_fixture(&state, "ordering", store.clone(), &server.base);
    let restore_state = state.clone();
    let restore =
        tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
    jira_asked
        .recv_timeout(Duration::from_secs(5))
        .expect("the restore asks Jira who the user is");
    assert_eq!(
        lock_field(&store.0).as_deref(),
        Some(ROTATED_OAUTH_RECORD),
        "the rotated token is stored by the time Jira is asked"
    );
    assert!(lock_field(&state.session).current.is_none());
    release.send(()).unwrap();
    restore.await.unwrap();
    let status = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(status["connected"], false);
    assert_eq!(status["credentials"]["restorePending"], false);
    assert_eq!(status["credentials"]["issue"], "forbidden");
    assert_eq!(status["method"], "oauth");
    assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
    assert_eq!(
        server.request_lines(),
        vec!["POST /relay".to_string(), myself]
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn credential_writes_hold_waits_for_the_startup_restore() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let (server, relay_asked, release) = scripted_http_server_holding(
        vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
                ),
            ),
            (myself, json_response(403, &json!({}))),
        ],
        "POST /relay",
    );
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let state = std::sync::Arc::new(JiraSession::default());
    let root = oauth_restore_fixture(&state, "hold-restore", store.clone(), &server.base);
    let _cleanup = RemoveOnDrop(root);
    let restore_state = state.clone();
    let restore =
        tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
    relay_asked
        .recv_timeout(Duration::from_secs(5))
        .expect("the restore asks the relay");
    let persistence = lock_field(&state.persistence).clone().unwrap();
    assert!(persistence.gate.try_lock().is_ok());

    let read = &store;
    let mut hold = Box::pin(
        state.with_credential_writes_held(Duration::from_secs(120), move || async move {
            lock_field(&read.0).clone()
        }),
    );
    assert!(futures_util::poll!(&mut hold).is_pending());
    release.send(()).unwrap();
    assert_eq!(hold.await, Some(Some(ROTATED_OAUTH_RECORD.to_vec())));
    let status = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(status["credentials"]["restorePending"], false);
    restore.await.unwrap();
}

// Forbidden is a refusal, not a rejection: the grant still renews, so each start renews it and asks Jira again.
#[tokio::test]
async fn forbidden_oauth_sign_in_stays_saved_and_is_retried_at_each_start() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let mut root = std::path::PathBuf::new();
    for (start, jira_status) in [(1, 403), (2, 403), (3, 200)] {
        let sent = format!("refresh-{start}");
        let issued = format!("refresh-{}", start + 1);
        let server = scripted_http_server(vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token": format!("access-{start}"), "refresh_token": issued, "expires_in":3600}),
                ),
            ),
            (
                myself.clone(),
                json_response(jira_status, &json!({"displayName": "Synthetic User"})),
            ),
        ]);
        let fresh = JiraSession::default();
        root = oauth_restore_fixture(&fresh, "forbidden-retried", store.clone(), &server.base);
        restore_saved_once(&fresh).await;
        let status = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
        let stored = String::from_utf8(lock_field(&store.0).clone().unwrap()).unwrap();
        let expected_record = String::from_utf8(SAVED_OAUTH_RECORD.to_vec())
            .unwrap()
            .replace("refresh-1", &issued);
        assert_eq!(stored, expected_record, "start {start}");
        assert!(
            stored.contains(&format!(r#""refresh":"{issued}""#)),
            "start {start}"
        );
        if jira_status == 403 {
            assert_eq!(status["connected"], false, "start {start}");
            assert_eq!(status["credentials"]["issue"], "forbidden", "start {start}");
            assert_eq!(status["method"], "oauth", "start {start}");
            assert_eq!(status["credentials"]["remembered"], false, "start {start}");
        } else {
            assert_eq!(status["connected"], true, "start {start}");
            assert_eq!(
                status["credentials"]["issue"],
                serde_json::Value::Null,
                "start {start}"
            );
            assert_eq!(status["method"], "oauth", "start {start}");
            assert_eq!(status["credentials"]["remembered"], true, "start {start}");
        }
        assert_eq!(
            status["credentials"]["cleanupPending"], false,
            "start {start}"
        );
        assert_eq!(
            server.request_lines(),
            vec!["POST /relay".to_string(), myself.clone()],
            "start {start}"
        );
        assert_eq!(
            serde_json::from_str::<Value>(
                server.raw_requests()[0].split_once("\r\n\r\n").unwrap().1
            )
            .unwrap(),
            json!({"grant_type": "refresh_token", "refresh_token": sent}),
            "start {start}: the relay receives the latest renewal token"
        );
        assert!(
            !root.join("jira-restore-blocked").exists(),
            "start {start}: a forbidden sign-in is not blocked from restoring"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn forbidden_oauth_sign_in_forgotten_stays_gone_after_restart() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (myself.clone(), json_response(403, &json!({}))),
    ]);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let first = JiraSession::default();
    let root = oauth_restore_fixture(&first, "forbidden-forgotten", store.clone(), &server.base);
    restore_saved_once(&first).await;
    let refused = serde_json::to_value(session_snapshot(&lock_field(&first.session))).unwrap();
    assert_eq!(refused["credentials"]["issue"], "forbidden");
    assert_eq!(refused["method"], "oauth");

    let (observer, updates) = test_status_channel();
    disconnect_session(&first, observer).await.unwrap();
    let forgotten = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(forgotten["credentials"]["cleanupPending"], false);
    assert_eq!(forgotten["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(forgotten["method"], serde_json::Value::Null);
    assert!(lock_field(&store.0).is_none());
    for status in [&refused, &forgotten] {
        let wire = status.to_string();
        for secret in ["refresh-1", "refresh-2", "access-2", FIRST_CLOUDID] {
            assert!(!wire.contains(secret), "a status must not carry {secret}");
        }
    }

    let restart_server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-3", "refresh_token": "refresh-3", "expires_in":3600}),
            ),
        ),
        (
            myself,
            json_response(200, &json!({"displayName": "Synthetic User"})),
        ),
    ]);
    let restarted = JiraSession::default();
    oauth_restore_fixture(
        &restarted,
        "forbidden-forgotten",
        store.clone(),
        &restart_server.base,
    );
    restore_saved_once(&restarted).await;
    let after = serde_json::to_value(session_snapshot(&lock_field(&restarted.session))).unwrap();
    assert_eq!(after["connected"], false);
    assert_eq!(after["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(after["method"], serde_json::Value::Null);
    assert_eq!(after["credentials"]["remembered"], false);
    assert!(
        restart_server.request_lines().is_empty(),
        "a forgotten sign-in sends nothing to the relay or Jira"
    );
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_restore_separates_a_rejected_token_from_an_unreachable_or_malformed_relay() {
    for (label, relay_response, expected_issue, expected_method) in [
        (
            "rejected",
            json_response(403, &json!({"error": "invalid_grant"})),
            "auth-failed",
            json!("oauth"),
        ),
        (
            "bad-gateway",
            json_response(502, &json!({})),
            "network",
            serde_json::Value::Null,
        ),
        (
            "no-refresh-token",
            json_response(200, &json!({"access_token": "access-2", "expires_in":3600})),
            "network",
            serde_json::Value::Null,
        ),
        (
            "not-json",
            "HTTP/1.1 200 Scripted\r\nContent-Type: text/plain\r\nContent-Length: 8\r\nConnection: close\r\n\r\nnot json"
                .to_string(),
            "network",
            serde_json::Value::Null,
        ),
    ] {
        let server = scripted_http_server(vec![
            ("POST /relay".into(), relay_response),
            (
                format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
                json_response(200, &json!({"displayName": "Synthetic User"})),
            ),
        ]);
        let store =
            std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
        let fresh = JiraSession::default();
        let root = oauth_restore_fixture(&fresh, label, store.clone(), &server.base);
        restore_saved_once(&fresh).await;
        let status =
            serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
        assert_eq!(status["connected"], false, "{label}");
        assert_eq!(status["credentials"]["issue"], expected_issue, "{label}");
        assert_eq!(status["method"], expected_method, "{label}");
        assert_eq!(status["credentials"]["remembered"], false, "{label}");
        assert_eq!(status["credentials"]["restorePending"], false, "{label}");
        assert_eq!(status["credentials"]["cleanupPending"], false, "{label}");
        assert_eq!(
            lock_field(&store.0).as_deref(),
            Some(SAVED_OAUTH_RECORD),
            "{label}: the saved record is left as it was"
        );
        assert_eq!(
            server.request_lines(),
            vec!["POST /relay".to_string()],
            "{label}: Jira is not asked without a refreshed token"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn a_saved_jira_oauth_sign_in_the_relay_could_not_serve_is_retried_and_a_throttled_one_is_not(
) {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let server = scripted_http_server_in_turn(vec![
        (
            "POST /relay".into(),
            vec![
                json_response(502, &json!({})),
                json_response(
                    200,
                    &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
                ),
            ],
        ),
        (
            myself,
            vec![json_response(
                200,
                &json!({"displayName": "Synthetic User"}),
            )],
        ),
    ]);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let fresh = JiraSession::default();
    let root = oauth_restore_fixture(&fresh, "retry-bad-gateway", store.clone(), &server.base);
    restore_saved_once(&fresh).await;
    let status = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
    assert_eq!(status["credentials"]["issue"], "network");
    assert!(retry_saved_restore(&fresh).await);
    let status = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(lock_field(&store.0).as_deref(), Some(ROTATED_OAUTH_RECORD));
    std::fs::remove_dir_all(root).unwrap();

    let server = scripted_http_server(vec![("POST /relay".into(), json_response(429, &json!({})))]);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let fresh = JiraSession::default();
    let root = oauth_restore_fixture(&fresh, "retry-throttled", store, &server.base);
    restore_saved_once(&fresh).await;
    let status = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
    assert_eq!(status["credentials"]["issue"], "network");
    assert!(!retry_saved_restore(&fresh).await);
    assert_eq!(server.request_lines(), vec!["POST /relay".to_string()]);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_restore_reports_the_method_when_jira_rejects_the_refreshed_token() {
    let myself = format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself");
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (myself.clone(), json_response(401, &json!({}))),
    ]);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
    let fresh = JiraSession::default();
    let root = oauth_restore_fixture(&fresh, "jira-rejects", store.clone(), &server.base);
    restore_saved_once(&fresh).await;
    let status = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
    assert_eq!(status["connected"], false);
    assert_eq!(status["credentials"]["issue"], "auth-failed");
    assert_eq!(status["method"], "oauth");
    assert_eq!(
        server.request_lines(),
        vec!["POST /relay".to_string(), myself]
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn failed_rotation_save_keeps_the_oauth_session_for_this_run() {
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(200, &json!({"displayName": "Synthetic User"})),
        ),
    ]);
    let (state, store, root) = replacement_fixture("oauth-rotation", ReplacementSaveFault::Write);
    *lock_field(&store.item) = Some(SAVED_OAUTH_RECORD.to_vec());
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    let (observer, updates) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    restore_saved_once(&state).await;
    let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pending["credentials"]["restorePending"], true);
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["credentials"]["restorePending"], false);
    assert_eq!(installed["credentials"]["cleanupPending"], true);
    assert_eq!(installed["credentials"]["issue"], "unavailable");
    let terminal = updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the stale record is retired");
    assert_eq!(terminal["connected"], true);
    assert_eq!(terminal["site"], "second.atlassian.net");
    assert_eq!(terminal["method"], "oauth");
    assert_eq!(terminal["credentials"]["remembered"], false);
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert_eq!(terminal["credentials"]["issue"], "unavailable");
    assert!(
        lock_field(&store.item).is_none(),
        "the record holding the spent refresh token is deleted"
    );
    assert!(matches!(
        lock_field(&state.session).current.as_ref(),
        Some(Session::OAuth { access, .. }) if access == "access-2"
    ));
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

struct RemoveOnDrop(std::path::PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn credential_writes_hold_refuses_after_a_failed_rotation_save() {
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(200, &json!({"displayName": "Synthetic User"})),
        ),
    ]);
    let (state, store, root) =
        replacement_fixture("oauth-hold-unsaved", ReplacementSaveFault::Write);
    let _cleanup = RemoveOnDrop(root);
    *lock_field(&store.item) = Some(SAVED_OAUTH_RECORD.to_vec());
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    let (observer, updates) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    restore_saved_once(&state).await;
    let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pending["credentials"]["restorePending"], true);
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["credentials"]["cleanupPending"], true);
    let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(terminal["connected"], true);
    assert_eq!(terminal["credentials"]["remembered"], false);

    let mut ran = false;
    let held = state
        .with_credential_writes_held(Duration::from_millis(300), || async { ran = true })
        .await;
    assert_eq!(held, None, "an unsaved sign-in keeps the run open");
    assert!(!ran);
}

#[tokio::test]
async fn failed_rotation_save_and_failed_jira_check_report_the_save_issue_and_retire_the_spent_record(
) {
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(502, &json!({})),
        ),
    ]);
    let (state, store, root) =
        replacement_fixture("oauth-rotation-unchecked", ReplacementSaveFault::Write);
    *lock_field(&store.item) = Some(SAVED_OAUTH_RECORD.to_vec());
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    let (observer, updates) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    restore_saved_once(&state).await;
    let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pending["credentials"]["restorePending"], true);
    let retiring = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(retiring["connected"], false);
    assert_eq!(retiring["credentials"]["restorePending"], false);
    assert_eq!(retiring["credentials"]["issue"], "unavailable");
    assert_eq!(retiring["credentials"]["cleanupPending"], true);
    let terminal = updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the stale record is retired");
    assert_eq!(terminal["connected"], false);
    assert_eq!(terminal["credentials"]["restorePending"], false);
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert_eq!(terminal["credentials"]["remembered"], false);
    assert_eq!(terminal["credentials"]["issue"], "unavailable");
    assert!(
        lock_field(&store.item).is_none(),
        "the record holding the spent refresh token is deleted"
    );
    assert!(lock_field(&state.session).current.is_none());
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn spent_oauth_record_cleanup_is_guarded_by_the_restore_block() {
    let server = scripted_http_server(vec![
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(502, &json!({})),
        ),
    ]);
    let (state, store, root) =
        replacement_fixture("oauth-rotation-held-cleanup", ReplacementSaveFault::Write);
    *lock_field(&store.item) = Some(SAVED_OAUTH_RECORD.to_vec());
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    let (entered, entered_rx) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel();
    *lock_field(&store.held_delete) = Some((entered, release_rx));
    let (observer, updates) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    restore_saved_once(&state).await;
    let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pending["credentials"]["restorePending"], true);
    let retiring = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(retiring["credentials"]["cleanupPending"], true);
    assert_eq!(retiring["credentials"]["issue"], "unavailable");
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        lock_field(&store.item).as_deref(),
        Some(SAVED_OAUTH_RECORD),
        "the spent record is still stored while its deletion is held"
    );
    assert!(
        root.join("jira-restore-blocked").exists(),
        "a restore block guards the spent record until its deletion is confirmed"
    );
    release.send(()).unwrap();
    let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert_eq!(terminal["credentials"]["issue"], "unavailable");
    assert!(lock_field(&store.item).is_none());
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn disconnect_or_a_newer_sign_in_during_oauth_refresh_cannot_store_the_rotated_token() {
    for newer_sign_in in [false, true] {
        let (server, relay_asked, release) = scripted_http_server_holding(
            vec![(
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token": "access-2", "refresh_token": "refresh-2", "expires_in":3600}),
                ),
            )],
            "POST /relay",
        );
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(SAVED_OAUTH_RECORD.to_vec()))));
        let state = std::sync::Arc::new(JiraSession::default());
        let root = oauth_restore_fixture(
            &state,
            if newer_sign_in {
                "stale-sign-in"
            } else {
                "stale-disconnect"
            },
            store.clone(),
            &server.base,
        );
        let restore_state = state.clone();
        let restore =
            tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
        relay_asked
            .recv_timeout(Duration::from_secs(5))
            .expect("the restore reaches the held relay");
        let (observer, updates) = test_status_channel();
        let expected_store = if newer_sign_in {
            install_replacement_basic(
                &state,
                "first.atlassian.net",
                "a@example.test",
                "synthetic-a".into(),
                observer,
            )
            .await;
            let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(installed["credentials"]["savePending"], true);
            let saved = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(saved["credentials"]["remembered"], true);
            Some(
                br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"}"#
                    .to_vec(),
            )
        } else {
            disconnect_session(&state, observer).await.unwrap();
            let cleared = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(cleared["credentials"]["cleanupPending"], false);
            None
        };
        assert_eq!(*lock_field(&store.0), expected_store);
        let before = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
        assert_eq!(before["connected"], newer_sign_in);
        release.send(()).unwrap();
        restore.await.unwrap();
        assert_eq!(
            *lock_field(&store.0),
            expected_store,
            "newer_sign_in={newer_sign_in}: a superseded restore must not store its rotated token"
        );
        assert_eq!(
            serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap(),
            before,
            "newer_sign_in={newer_sign_in}: a superseded restore must not change the session"
        );
        assert!(
            updates.try_recv().is_err(),
            "a superseded restore must not publish"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn credential_writes_hold_waits_for_the_restore_attempt_and_every_save() {
    let state = JiraSession::default();
    let mut hold =
        Box::pin(state.with_credential_writes_held(Duration::from_secs(120), || async {}));
    // No restore has been attempted.
    assert!(futures_util::poll!(&mut hold).is_pending());

    {
        let mut cell = lock_field(&state.session);
        cell.restore_attempted = true;
        cell.credentials.save_pending = true;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    // A save is still owed.
    assert!(futures_util::poll!(&mut hold).is_pending());

    lock_field(&state.session).credentials.save_pending = false;
    assert_eq!(hold.await, Some(()));
}

#[tokio::test(start_paused = true)]
async fn credential_writes_hold_gives_up_without_running_when_a_save_stays_owed() {
    let state = JiraSession::default();
    {
        let mut cell = lock_field(&state.session);
        cell.restore_attempted = true;
        cell.credentials.save_pending = true;
    }
    let limit = Duration::from_secs(120);
    let mut ran = false;
    let held = tokio::time::timeout(
        limit * 2,
        state.with_credential_writes_held(limit, || {
            ran = true;
            async {}
        }),
    )
    .await
    .expect("the hold gives up at its limit");
    assert_eq!(held, None);
    assert!(!ran);
}

#[tokio::test(start_paused = true)]
async fn credential_writes_hold_keeps_the_store_gate_while_it_runs() {
    let state = JiraSession::default();
    let store = Arc::new(MemoryStore(Mutex::new(None)));
    let root = oauth_restore_fixture(&state, "hold-store-gate", store, "http://127.0.0.1:1");
    let _cleanup = RemoveOnDrop(root);
    lock_field(&state.session).restore_attempted = true;
    let persistence = lock_field(&state.persistence).clone().unwrap();

    let held = state
        .with_credential_writes_held(Duration::from_secs(120), || async {
            persistence.gate.try_lock().is_err()
        })
        .await;
    assert_eq!(held, Some(true));
    assert!(persistence.gate.try_lock().is_ok());
}
