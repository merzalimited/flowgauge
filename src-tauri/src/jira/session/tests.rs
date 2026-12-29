use super::*;
use crate::http::http_client_with_timeouts;
use crate::jira::oauth::{
    current_oauth_attempt, finish_oauth_grant, jira_oauth_select_site_impl,
    parse_accessible_resources, OAuthTokens, PendingOAuth,
};
use crate::jira::session::JiraAccount;
use crate::jira::test_support::{
    install_for_test, install_replacement_basic, refuse_delete_worker_launch, replacement_fixture,
    test_status_channel, FirstSaveBarrierStore, LoggingMemoryStore, MemoryStore,
    ReplacementFailureStore, ReplacementSaveFault, SaveDeleteBarrierStore, FIRST_CLOUDID,
};
use crate::test_support::{
    isolated_test_owner, json_response, scripted_http_server, ProcessLogCapture, TempDir,
    ThreadLogCapture,
};
use serde_json::json;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::Manager;

struct RejectingStore(Mutex<Option<Vec<u8>>>);

impl crate::jira_credentials::CredentialStore for RejectingStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(lock_field(&self.0).clone())
    }
    fn save(&self, _bytes: &[u8]) -> Result<(), CredentialIssue> {
        Err(CredentialIssue::Unavailable)
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        Ok(())
    }
}

#[test]
fn delete_verified_reads_back_once_and_rejects_uncertainty() {
    use std::sync::atomic::AtomicUsize;

    struct CountingStore {
        readback: Result<Option<Vec<u8>>, CredentialIssue>,
        deletion: Result<(), CredentialIssue>,
        loads: AtomicUsize,
        deletes: AtomicUsize,
    }

    impl crate::jira_credentials::CredentialStore for CountingStore {
        fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
            self.loads.fetch_add(1, Ordering::SeqCst);
            self.readback.clone()
        }

        fn save(&self, _bytes: &[u8]) -> Result<(), CredentialIssue> {
            unreachable!("delete verification must not save")
        }

        fn delete(&self) -> Result<(), CredentialIssue> {
            self.deletes.fetch_add(1, Ordering::SeqCst);
            self.deletion
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum Expected {
        Success,
        IncompleteForget,
        Interrupted,
    }

    for (name, readback, deletion, current_limit, expected, deletes, loads) in [
        ("absent", Ok(None), Ok(()), 3, Expected::Success, 1, 1),
        (
            "retained",
            Ok(Some(b"old synthetic item".to_vec())),
            Ok(()),
            3,
            Expected::IncompleteForget,
            1,
            1,
        ),
        (
            "uncertain readback",
            Err(CredentialIssue::Unavailable),
            Ok(()),
            3,
            Expected::IncompleteForget,
            1,
            1,
        ),
        (
            "delete refused",
            Ok(None),
            Err(CredentialIssue::IncompleteForget),
            3,
            Expected::IncompleteForget,
            1,
            0,
        ),
        (
            "superseded before delete",
            Ok(None),
            Ok(()),
            0,
            Expected::Interrupted,
            0,
            0,
        ),
        (
            "superseded before readback",
            Ok(None),
            Ok(()),
            1,
            Expected::Interrupted,
            1,
            0,
        ),
        (
            "superseded after readback",
            Ok(None),
            Ok(()),
            2,
            Expected::Interrupted,
            1,
            1,
        ),
    ] {
        let store = std::sync::Arc::new(CountingStore {
            readback,
            deletion,
            loads: AtomicUsize::new(0),
            deletes: AtomicUsize::new(0),
        });
        let persistence = JiraPersistence {
            store: store.clone(),
            block_path: std::path::PathBuf::new(),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        };
        let checks = std::cell::Cell::new(0);
        let result = persistence.delete_verified(|| {
            checks.set(checks.get() + 1);
            checks.get() <= current_limit
        });
        assert!(
            matches!(
                (&result, expected),
                (Ok(()), Expected::Success)
                    | (
                        Err(CredentialIssue::IncompleteForget),
                        Expected::IncompleteForget
                    )
                    | (Err(CredentialIssue::Interrupted), Expected::Interrupted)
            ),
            "{name}: unexpected outcome {result:?}"
        );
        assert_eq!(store.deletes.load(Ordering::SeqCst), deletes, "{name}");
        assert_eq!(store.loads.load(Ordering::SeqCst), loads, "{name}");
    }
}

#[tokio::test]
async fn disconnect_and_replacement_fence_delayed_credential_operations() {
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(None)));
    let dir = TempDir::new("275-epoch-races");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let first = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    let second = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    assert_eq!(
        install_for_test(
            &state,
            first,
            Session::Basic {
                site: "first.atlassian.net".into(),
                email: "a@example.test".into(),
                token: "synthetic-a".into(),
                account: JiraAccount::default(),
            },
        )
        .await
        .err(),
        Some(JiraFailure::Superseded)
    );
    let (observer, saved_status) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    install_for_test(
        &state,
        second,
        Session::Basic {
            site: "second.atlassian.net".into(),
            email: "b@example.test".into(),
            token: "synthetic-b".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed = saved_status.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(
        saved_status.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["remembered"],
        true
    );
    let Ok(jira_credentials::Saved::Basic(record)) =
        jira_credentials::decode_saved(&lock_field(&store.0).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(record.site, "second.atlassian.net");
    let (observer, cleared_status) = test_status_channel();
    disconnect_session(&state, observer).await.unwrap();
    assert_eq!(
        cleared_status.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]
            ["cleanupPending"],
        false
    );
    assert!(lock_field(&store.0).is_none());
    assert_eq!(
        install_for_test(
            &state,
            second,
            Session::Basic {
                site: "first.atlassian.net".into(),
                email: "a@example.test".into(),
                token: "synthetic-a".into(),
                account: JiraAccount::default(),
            },
        )
        .await
        .err(),
        Some(JiraFailure::Superseded)
    );
    assert!(lock_field(&state.session).current.is_none());
}

#[tokio::test]
async fn basic_restart_restores_only_the_saved_identity() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
    let dir = TempDir::new("275-restart");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let fresh = JiraSession::default();
    *lock_field(&fresh.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&fresh.myself_for_test) = Some(std::sync::Arc::new(|site, email, token| {
        assert_eq!(
            (site, email, token),
            ("first.atlassian.net", "a@example.test", "synthetic-a")
        );
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "Synthetic User".into(),
        })
    }));
    restore_saved_once(&fresh).await;
    match lock_field(&fresh.session).current.as_ref() {
        Some(Session::Basic {
            site, email, token, ..
        }) => assert_eq!(
            (site.as_str(), email.as_str(), token.as_str()),
            ("first.atlassian.net", "a@example.test", "synthetic-a")
        ),
        _ => panic!("a fresh process must restore exactly the saved account"),
    }
    assert!(lock_field(&fresh.session).credentials.remembered);
}

#[tokio::test]
async fn restore_commit_block_failure_exposes_cleanup_recovery() {
    for filesystem_failure in [false, true] {
        let saved = jira_credentials::encode_record(
            "first.atlassian.net".into(),
            "a@example.test".into(),
            "synthetic-a".into(),
        )
        .unwrap();
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
        let dir = TempDir::new(&format!("275-commit-block-{filesystem_failure}"));
        let parent = dir.0.join("app-data");
        std::fs::create_dir_all(&parent).unwrap();
        let block = parent.join("jira-restore-blocked");
        let state = JiraSession::default();
        *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
            store: store.clone(),
            block_path: block.clone(),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        }));
        let callback_parent = parent.clone();
        let callback_block = block.clone();
        *lock_field(&state.myself_for_test) =
            Some(std::sync::Arc::new(move |site, email, token| {
                assert_eq!(
                    (site, email, token),
                    ("first.atlassian.net", "a@example.test", "synthetic-a")
                );
                if filesystem_failure {
                    std::fs::remove_dir(&callback_parent).unwrap();
                    std::fs::write(&callback_parent, []).unwrap();
                } else {
                    jira_credentials::establish_restore_block(&callback_block).unwrap();
                }
                Ok(JiraAccount {
                    id: "synthetic-account-id".into(),
                    name: "Synthetic User".into(),
                })
            }));
        let (observer, updates) = test_status_channel();
        lock_field(&state.session).observer = Some(observer);
        restore_saved_once(&state).await;
        let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(pending["credentials"]["restorePending"], true);
        let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(terminal["connected"], false);
        assert_eq!(terminal["credentials"]["restorePending"], false);
        assert_eq!(terminal["credentials"]["cleanupPending"], true);
        assert_eq!(
            terminal["credentials"]["issue"],
            if filesystem_failure {
                "filesystem"
            } else {
                "incomplete-forget"
            }
        );
        assert!(lock_field(&state.session).current.is_none());
        if filesystem_failure {
            std::fs::remove_file(&parent).unwrap();
            std::fs::create_dir(&parent).unwrap();
        }
        let (disconnect_observer, cleared_updates) = test_status_channel();
        let disconnected = disconnect_session(&state, disconnect_observer)
            .await
            .unwrap();
        assert!(!disconnected.connected);
        let cleared = cleared_updates
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        assert_eq!(cleared["credentials"]["cleanupPending"], false);
        assert_eq!(cleared["credentials"]["issue"], serde_json::Value::Null);
        assert!(lock_field(&store.0).is_none());
        assert!(!block.exists());
    }

    let dir = TempDir::new("275-commit-corrupt");
    let root = &dir.0;
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: std::sync::Arc::new(MemoryStore(Mutex::new(Some(
            b"not a saved record".to_vec(),
        )))),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("corrupt saved records must never authenticate")
    }));
    restore_saved_once(&state).await;
    let corrupt = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(corrupt["connected"], false);
    assert_eq!(corrupt["credentials"]["restorePending"], false);
    assert_eq!(corrupt["credentials"]["cleanupPending"], true);
    assert_eq!(corrupt["credentials"]["issue"], "corrupt");
}

#[tokio::test]
async fn restore_distinguishes_rejected_credentials_from_network_failure() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved.clone()))));
    let dir = TempDir::new("275-restore-errors");
    let root = &dir.0;
    for (error, expected_issue, expected_method) in [
        (JiraFailure::AuthFailed, "auth-failed", json!("basic")),
        (JiraFailure::Forbidden, "forbidden", json!("basic")),
        (
            JiraFailure::NetworkError {
                endpoint: "/myself",
            },
            "network",
            serde_json::Value::Null,
        ),
    ] {
        let fresh = JiraSession::default();
        *lock_field(&fresh.persistence) = Some(std::sync::Arc::new(JiraPersistence {
            store: store.clone(),
            block_path: root.join("jira-restore-blocked"),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        }));
        *lock_field(&fresh.myself_for_test) =
            Some(std::sync::Arc::new(move |site, email, token| {
                assert_eq!(
                    (site, email, token),
                    ("first.atlassian.net", "a@example.test", "synthetic-a")
                );
                Err(error)
            }));
        restore_saved_once(&fresh).await;
        let cell = lock_field(&fresh.session);
        assert!(
            cell.current.is_none(),
            "{error} must not install a saved session"
        );
        let status = serde_json::to_value(session_snapshot(&cell)).unwrap();
        assert_eq!(status["connected"], false);
        assert_eq!(status["credentials"]["issue"], expected_issue);
        assert_eq!(status["method"], expected_method, "{error}");
        assert_eq!(status["credentials"]["remembered"], false);
        assert_eq!(*lock_field(&store.0).as_ref().unwrap(), saved);
    }
}

#[tokio::test]
async fn restore_reports_an_unavailable_keychain_and_keeps_the_saved_sign_in() {
    #[derive(Default)]
    struct UnavailableStore {
        deletes: std::sync::atomic::AtomicUsize,
    }

    impl crate::jira_credentials::CredentialStore for UnavailableStore {
        fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
            Err(CredentialIssue::Unavailable)
        }

        fn save(&self, _bytes: &[u8]) -> Result<(), CredentialIssue> {
            unreachable!("a restore must not save")
        }

        fn delete(&self) -> Result<(), CredentialIssue> {
            self.deletes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    let store = std::sync::Arc::new(UnavailableStore::default());
    let dir = TempDir::new("2839-unavailable-keychain");
    let block_path = dir.0.join("jira-restore-blocked");
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: block_path.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("an unreadable keychain must never authenticate")
    }));
    restore_saved_once(&state).await;
    let status = status_json(&state);
    assert_eq!(status["connected"], false);
    assert_eq!(status["credentials"]["issue"], "unavailable");
    assert_eq!(store.deletes.load(Ordering::SeqCst), 0);
    assert!(!block_path.exists());
}

// A fresh process holding one saved Basic sign-in in `store`, its restore block under `dir`.
fn saved_basic_session(store: std::sync::Arc<MemoryStore>, dir: &TempDir) -> JiraSession {
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: dir.0.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    state
}

fn saved_basic_record() -> Vec<u8> {
    jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap()
}

fn restored_account() -> JiraAccount {
    JiraAccount {
        id: "synthetic-account-id".into(),
        name: "Synthetic User".into(),
    }
}

fn status_json(state: &JiraSession) -> serde_json::Value {
    serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap()
}

#[tokio::test]
async fn a_saved_jira_sign_in_that_could_not_reach_jira_is_restored_by_a_retry() {
    let saved = saved_basic_record();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved.clone()))));
    let dir = TempDir::new("2574-retry-restores");
    let state = saved_basic_session(store.clone(), &dir);
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = calls.clone();
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
        match counted.fetch_add(1, Ordering::SeqCst) {
            0 => Err(JiraFailure::NetworkError {
                endpoint: "/myself",
            }),
            _ => Ok(restored_account()),
        }
    }));
    restore_saved_once(&state).await;
    let failed = status_json(&state);
    assert_eq!(failed["connected"], false);
    assert_eq!(failed["credentials"]["issue"], "network");
    assert!(retry_saved_restore(&state).await);
    let restored = status_json(&state);
    assert_eq!(restored["connected"], true);
    assert_eq!(restored["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(*lock_field(&store.0).as_ref().unwrap(), saved);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_jira_disconnect_before_or_during_a_retry_wins() {
    // Before: Disconnect leaves nothing to retry, so Jira is not asked again.
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved_basic_record()))));
    let dir = TempDir::new("2574-retry-disconnect-before");
    let state = saved_basic_session(store, &dir);
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = calls.clone();
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
        counted.fetch_add(1, Ordering::SeqCst);
        Err(JiraFailure::NetworkError {
            endpoint: "/myself",
        })
    }));
    restore_saved_once(&state).await;
    let (observer, _updates) = test_status_channel();
    disconnect_session(&state, observer).await.unwrap();
    assert!(!retry_saved_restore(&state).await);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(status_json(&state)["connected"], false);

    // During: Disconnect and its cleanup finish while the retry waits on Jira's answer.
    let (entered, seen) = std::sync::mpsc::channel();
    let (release, waiting) = std::sync::mpsc::channel::<()>();
    let waiting = Mutex::new(waiting);
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved_basic_record()))));
    let dir = TempDir::new("2574-retry-disconnect-during");
    let state = std::sync::Arc::new(saved_basic_session(store.clone(), &dir));
    let calls = std::sync::atomic::AtomicUsize::new(0);
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(JiraFailure::NetworkError {
                endpoint: "/myself",
            });
        }
        entered.send(()).unwrap();
        let _ = lock_field(&waiting).recv();
        Ok(restored_account())
    }));
    restore_saved_once(&state).await;
    let retrying = tokio::spawn({
        let state = state.clone();
        async move { retry_saved_restore(&state).await }
    });
    seen.recv_timeout(Duration::from_secs(5))
        .expect("the retry reached Jira");
    let (observer, _updates) = test_status_channel();
    disconnect_session(&state, observer).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while lock_field(&state.session).credentials.cleanup_pending {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Disconnect's cleanup finished within 5 seconds");
    release.send(()).unwrap();
    retrying.await.unwrap();
    assert!(lock_field(&state.session).current.is_none());
    assert_eq!(status_json(&state)["connected"], false);
    assert!(lock_field(&store.0).is_none());
}

#[tokio::test]
async fn a_retry_never_rechecks_a_jira_sign_in_jira_refused_or_throttled() {
    for (error, expected_issue, expected_method) in [
        (JiraFailure::AuthFailed, "auth-failed", json!("basic")),
        (JiraFailure::Forbidden, "forbidden", json!("basic")),
        (
            JiraFailure::Throttled {
                endpoint: "/myself",
                retry: None,
                offer_token: false,
            },
            "network",
            serde_json::Value::Null,
        ),
    ] {
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved_basic_record()))));
        let dir = TempDir::new("2574-retry-refused");
        let state = saved_basic_session(store, &dir);
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = calls.clone();
        *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(error)
        }));
        restore_saved_once(&state).await;
        let refused = status_json(&state);
        assert_eq!(refused["credentials"]["issue"], expected_issue, "{error}");
        assert_eq!(refused["method"], expected_method, "{error}");
        assert!(!retry_saved_restore(&state).await, "{error}");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "{error}");
        let after = status_json(&state);
        assert_eq!(after["credentials"]["issue"], expected_issue, "{error}");
        assert_eq!(after["method"], expected_method, "{error}");
    }
}

// The wrapper logs the failure's kind, never the site, email or token it was given.
#[tokio::test]
async fn connect_logs_its_failure_kind_unchanged() {
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let capture = ThreadLogCapture::start();
    let (observer, _updates) = test_status_channel();
    let result = jira_connect(
        app.state(),
        "evil.example.com".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
        observer,
    )
    .await;
    assert_eq!(result.err(), Some(JiraFailure::InvalidSite));
    assert_eq!(capture.lines(), vec!["connect: invalid-site".to_string()]);
}

#[tokio::test]
async fn log_lines_never_contain_a_token_or_email() {
    const TOKEN: &str = "ATATT-super-secret-token";
    const EMAIL: &str = "user@example.com";
    // base64("user@example.com:ATATT-super-secret-token"), the Basic header's value.
    const BASIC: &str = "dXNlckBleGFtcGxlLmNvbTpBVEFUVC1zdXBlci1zZWNyZXQtdG9rZW4=";
    let dir = TempDir::new("2839-connect-log");
    let app = tauri::test::mock_app();
    assert!(app.manage(saved_basic_session(
        std::sync::Arc::new(MemoryStore(Mutex::new(None))),
        &dir
    )));
    let state = app.state::<JiraSession>();
    let capture = ThreadLogCapture::start();
    let connect = |observer| {
        jira_connect(
            app.state(),
            "first.atlassian.net".into(),
            EMAIL.into(),
            TOKEN.into(),
            observer,
        )
    };

    *lock_field(&state.myself_for_test) =
        Some(std::sync::Arc::new(|_, _, _| Err(JiraFailure::AuthFailed)));
    let (observer, _refused_updates) = test_status_channel();
    assert_eq!(connect(observer).await.err(), Some(JiraFailure::AuthFailed));
    *lock_field(&state.myself_for_test) =
        Some(std::sync::Arc::new(|_, _, _| Ok(restored_account())));
    let (observer, updates) = test_status_channel();
    assert!(connect(observer).await.is_ok());
    // The save finishes on its own thread; wait for it before the folder is removed.
    while updates.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["savePending"]
        != false
    {}

    let lines = capture.lines();
    for expected in ["connect: auth-failed", "connect: ok"] {
        assert!(lines.iter().any(|line| line == expected), "{expected}");
    }
    for line in &lines {
        for secret in [TOKEN, EMAIL, BASIC] {
            assert!(!line.contains(secret), "a log line leaked {secret}");
        }
    }
}

#[tokio::test]
async fn rejected_or_forbidden_basic_sign_in_forgotten_stays_gone_after_restart() {
    for (issue, refusal) in [
        ("auth-failed", JiraFailure::AuthFailed),
        ("forbidden", JiraFailure::Forbidden),
    ] {
        let saved = jira_credentials::encode_record(
            "first.atlassian.net".into(),
            "a@example.test".into(),
            "synthetic-a".into(),
        )
        .unwrap();
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
        let dir = TempDir::new(&format!("2130-forget-{issue}"));
        let root = &dir.0;
        let persistence = || {
            std::sync::Arc::new(JiraPersistence {
                store: store.clone(),
                block_path: root.join("jira-restore-blocked"),
                gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
                _owner: isolated_test_owner(),
            })
        };
        let first = JiraSession::default();
        *lock_field(&first.persistence) = Some(persistence());
        *lock_field(&first.myself_for_test) =
            Some(std::sync::Arc::new(move |_, _, _| Err(refusal)));
        restore_saved_once(&first).await;
        let refused = serde_json::to_value(session_snapshot(&lock_field(&first.session))).unwrap();
        assert_eq!(refused["credentials"]["issue"], issue);
        assert_eq!(refused["method"], "basic", "{issue}");
        let serialized = refused.to_string();
        for secret in ["a@example.test", "synthetic-a", "first.atlassian.net"] {
            assert!(!serialized.contains(secret), "the status leaked {secret}");
        }

        let (observer, updates) = test_status_channel();
        disconnect_session(&first, observer).await.unwrap();
        let forgotten = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(forgotten["credentials"]["cleanupPending"], false, "{issue}");
        assert_eq!(
            forgotten["credentials"]["issue"],
            serde_json::Value::Null,
            "{issue}"
        );
        assert_eq!(forgotten["method"], serde_json::Value::Null, "{issue}");
        assert!(lock_field(&store.0).is_none(), "{issue}");

        let restarted = JiraSession::default();
        *lock_field(&restarted.persistence) = Some(persistence());
        *lock_field(&restarted.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
            panic!("a forgotten sign-in must never authenticate")
        }));
        restore_saved_once(&restarted).await;
        let after =
            serde_json::to_value(session_snapshot(&lock_field(&restarted.session))).unwrap();
        assert_eq!(after["credentials"]["issue"], serde_json::Value::Null);
        assert_eq!(after["method"], serde_json::Value::Null);
        assert_eq!(after["credentials"]["remembered"], false);
    }
}

// Forbidden is a refusal, not a rejection: the token may still work, so each start asks again.
#[tokio::test]
async fn forbidden_basic_sign_in_stays_saved_and_is_retried_at_each_start() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved.clone()))));
    let dir = TempDir::new("2164-forbidden-retried");
    let root = &dir.0;
    let block_path = root.join("jira-restore-blocked");
    let authentications = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let start_answering = |error: Option<JiraFailure>| {
        let session = JiraSession::default();
        *lock_field(&session.persistence) = Some(std::sync::Arc::new(JiraPersistence {
            store: store.clone(),
            block_path: block_path.clone(),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        }));
        let calls = authentications.clone();
        *lock_field(&session.myself_for_test) =
            Some(std::sync::Arc::new(move |site, email, token| {
                assert_eq!(
                    (site, email, token),
                    ("first.atlassian.net", "a@example.test", "synthetic-a")
                );
                calls.fetch_add(1, Ordering::SeqCst);
                match &error {
                    Some(error) => Err(*error),
                    None => Ok(JiraAccount {
                        id: "synthetic-account-id".into(),
                        name: "First".into(),
                    }),
                }
            }));
        session
    };
    for start in 1..=2 {
        let session = start_answering(Some(JiraFailure::Forbidden));
        restore_saved_once(&session).await;
        let status = serde_json::to_value(session_snapshot(&lock_field(&session.session))).unwrap();
        assert_eq!(status["connected"], false, "start {start}");
        assert_eq!(status["credentials"]["issue"], "forbidden", "start {start}");
        assert_eq!(status["credentials"]["remembered"], false, "start {start}");
        assert_eq!(
            *lock_field(&store.0).as_ref().unwrap(),
            saved,
            "start {start}"
        );
        assert!(!block_path.exists(), "start {start}");
        assert_eq!(authentications.load(Ordering::SeqCst), start);
    }
    let accepted = start_answering(None);
    restore_saved_once(&accepted).await;
    let status = serde_json::to_value(session_snapshot(&lock_field(&accepted.session))).unwrap();
    assert_eq!(status["connected"], true);
    assert_eq!(status["credentials"]["remembered"], true);
    assert_eq!(authentications.load(Ordering::SeqCst), 3);
}

// The real-wire half: authenticate_basic hard-codes https://{site}, so the restore test above
// needs the hook and only this one sees a 403 on a socket.
#[tokio::test]
async fn forbidden_basic_answer_is_reported_after_one_request() {
    let server = scripted_http_server(vec![("GET /myself".into(), json_response(403, &json!({})))]);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let url = reqwest::Url::parse(&format!("{}/myself", server.base)).unwrap();
    let cancel = AtomicBool::new(false);
    let result = get_json(
        &client,
        url,
        &RequestAuth::Fixed("Basic test-only".into()),
        "/myself",
        &cancel,
    )
    .await;
    assert_eq!(result, Err(JiraFailure::Forbidden));
    assert_eq!(server.request_lines(), vec!["GET /myself"]);
}

#[tokio::test]
async fn first_status_command_streams_pending_before_store_release() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let dir = TempDir::new("275-first-progress");
    let root = &dir.0;
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved)))),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "First".into(),
        })
    }));
    let gate = persistence.gate.clone().lock_owned().await;
    let (observer, updates) = test_status_channel();
    let handle = app.handle().clone();
    let (completed, mut completion) = tokio::sync::oneshot::channel();
    let command = tauri::async_runtime::spawn(async move {
        let _ = completed.send(jira_session_status(handle.state(), observer).await.unwrap());
    });
    let pending = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(update) = updates.try_recv() {
                break update;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("first command streams progress while the store is held");
    assert_eq!(pending["connected"], false);
    assert_eq!(pending["credentials"]["restorePending"], true);
    assert!(
        completion.try_recv().is_err(),
        "first command still waits on the store"
    );
    drop(gate);
    let reply = completion.await.unwrap();
    command.await.unwrap();
    assert!(reply.connected);
    assert!(reply.credentials.remembered);
    let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(terminal["connected"], true);
    assert_eq!(terminal["credentials"]["restorePending"], false);
}

#[tokio::test]
async fn failed_manual_attempt_retires_pending_restore() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let dir = TempDir::new("275-manual-attempt");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved)))),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|site, _, _| {
        assert_eq!(
            site, "second.atlassian.net",
            "obsolete restore must not authenticate"
        );
        Err(JiraFailure::AuthFailed)
    }));
    let gate = persistence.gate.clone().lock_owned().await;
    let restore_handle = app.handle().clone();
    let first = tauri::async_runtime::spawn(async move {
        let state = restore_handle.state::<JiraSession>();
        restore_saved_once(&state).await;
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !lock_field(&state.session).restore_attempted {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("first restore starts behind the store gate");
    assert!(lock_field(&state.session).credentials.restore_pending);
    let (observer, updates) = test_status_channel();
    let result = jira_connect_impl(
        app.state(),
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-b".into(),
        observer,
    )
    .await;
    assert_eq!(result.err(), Some(JiraFailure::AuthFailed));
    let (status_observer, status_updates) = test_status_channel();
    let snapshot = jira_session_status(app.state(), status_observer)
        .await
        .unwrap();
    assert!(!snapshot.connected);
    assert!(!snapshot.credentials.restore_pending);
    assert!(matches!(
        snapshot.credentials.issue,
        Some(CredentialIssue::Interrupted)
    ));
    assert!(
        updates.try_recv().is_err(),
        "attempt transition must not preempt a later install reply"
    );
    drop(gate);
    first.await.unwrap();
    assert!(
        status_updates.try_recv().is_err(),
        "obsolete restore must not notify the latest observer"
    );
    assert!(lock_field(&state.session).current.is_none());
}

#[tokio::test]
async fn superseding_attempt_marks_pending_cleanup_interrupted() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let dir = TempDir::new("275-interrupted-cleanup");
    let root = &dir.0;
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved.clone()))));
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    lock_field(&state.session).restore_attempted = true;
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|site, _, _| {
        assert_eq!(site, "second.atlassian.net");
        Err(JiraFailure::AuthFailed)
    }));
    let gate = persistence.gate.clone().lock_owned().await;
    let (oauth_observer, oauth_updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, oauth_observer);
    install_for_test(
        &state,
        mine,
        Session::OAuth {
            cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".into(),
            access: "synthetic-oauth".into(),
            site_url: "first.atlassian.net".into(),
            account: JiraAccount::default(),
            refresh: None,
            expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
            renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
            generation: 0,
            attempt: 0,
            last_result: None,
            timer_enabled: false,
            renewal: None,
        },
    )
    .await
    .unwrap();
    let installed = oauth_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["site"], "first.atlassian.net");
    assert_eq!(installed["method"], "oauth");
    assert_eq!(installed["credentials"]["remembered"], false);
    assert_eq!(installed["credentials"]["savePending"], false);
    assert_eq!(installed["credentials"]["cleanupPending"], true);
    assert_eq!(installed["credentials"]["issue"], serde_json::Value::Null);
    let initial = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(initial["connected"], true);
    assert_eq!(initial["method"], "oauth");
    assert_eq!(initial["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(initial["credentials"]["cleanupPending"], true);
    assert!(persistence.blocked().unwrap());
    assert_eq!(persistence.store.load().unwrap(), Some(saved.clone()));

    let (manual_observer, manual_updates) = test_status_channel();
    let failed = jira_connect_impl(
        app.state(),
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-b".into(),
        manual_observer,
    )
    .await;
    assert_eq!(failed.err(), Some(JiraFailure::AuthFailed));
    let (status_observer, _) = test_status_channel();
    let after_manual = serde_json::to_value(
        jira_session_status(app.state(), status_observer)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(after_manual["connected"], true);
    assert_eq!(after_manual["method"], "oauth");
    assert_eq!(after_manual["site"], "first.atlassian.net");
    assert_eq!(after_manual["credentials"]["issue"], "interrupted");
    assert_eq!(after_manual["credentials"]["cleanupPending"], true);
    assert!(persistence.blocked().unwrap());

    let (choice_observer, choice_updates) = test_status_channel();
    let choice_epoch = begin_credential_attempt(&state, choice_observer);
    let candidates = parse_accessible_resources(&serde_json::json!([
        {"id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://first.atlassian.net", "name": "First", "scopes": ["read:jira-work"]},
        {"id": "2324a887-8877-4dc0-a8e4-abc123def456", "url": "https://second.atlassian.net", "name": "Second", "scopes": ["read:jira-work"]}
    ]))
    .unwrap();
    *lock_field(&state.pending_oauth) = Some(PendingOAuth {
        tokens: OAuthTokens {
            access: "synthetic-grant".into(),
            refresh: None,
            expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
            renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
        },
        candidates,
        epoch: choice_epoch,
    });
    let abandoned = jira_oauth_select_site_impl(app.state(), 2, test_status_channel().0).await;
    assert_eq!(abandoned.err(), Some(JiraFailure::InvalidSiteIndex));
    let (latest_observer, latest_updates) = test_status_channel();
    let after_abandonment = serde_json::to_value(
        jira_session_status(app.state(), latest_observer)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(after_abandonment["connected"], true);
    assert_eq!(after_abandonment["method"], "oauth");
    assert_eq!(after_abandonment["credentials"]["issue"], "interrupted");
    assert_eq!(after_abandonment["credentials"]["cleanupPending"], true);
    assert!(lock_field(&state.pending_oauth).is_none());
    assert!(persistence.blocked().unwrap());
    assert!(oauth_updates.try_recv().is_err());
    assert!(manual_updates.try_recv().is_err());
    assert!(choice_updates.try_recv().is_err());

    assert!(
        std::sync::Arc::strong_count(&persistence) > 2,
        "the old cleanup still owns a persistence handle"
    );
    drop(gate);
    tokio::time::timeout(Duration::from_secs(5), async {
        while std::sync::Arc::strong_count(&persistence) != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("obsolete cleanup releases its persistence handle");
    assert!(
        latest_updates.try_recv().is_err(),
        "obsolete worker cannot report completion"
    );
    let after_worker = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(after_worker["connected"], true);
    assert_eq!(after_worker["credentials"]["issue"], "interrupted");
    assert_eq!(after_worker["credentials"]["cleanupPending"], true);
    assert_eq!(persistence.store.load().unwrap(), Some(saved.clone()));
    assert!(persistence.blocked().unwrap());

    for (issue, literal) in [
        (CredentialIssue::RestoreBlockFailed, "restore-block-failed"),
        (CredentialIssue::IncompleteForget, "incomplete-forget"),
        (CredentialIssue::Filesystem, "filesystem"),
        (CredentialIssue::Unconfirmed, "unconfirmed"),
    ] {
        lock_field(&state.session).credentials.issue = Some(issue);
        let failed = jira_connect_impl(
            app.state(),
            "second.atlassian.net".into(),
            "b@example.test".into(),
            "synthetic-b".into(),
            test_status_channel().0,
        )
        .await;
        assert_eq!(failed.err(), Some(JiraFailure::AuthFailed));
        let status = serde_json::to_value(
            jira_session_status(app.state(), test_status_channel().0)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(status["connected"], true);
        assert_eq!(status["method"], "oauth");
        assert_eq!(status["credentials"]["cleanupPending"], true);
        assert_eq!(status["credentials"]["issue"], literal);
        assert!(persistence.blocked().unwrap());
        assert_eq!(persistence.store.load().unwrap(), Some(saved.clone()));
    }

    let gate = persistence.gate.clone().lock_owned().await;
    let (disconnect_observer, disconnect_updates) = test_status_channel();
    let disconnected = jira_disconnect(app.state(), disconnect_observer)
        .await
        .unwrap();
    assert!(!disconnected.connected);
    assert!(disconnected.credentials.cleanup_pending);
    drop(gate);
    let terminal = disconnect_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(terminal["connected"], false);
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert_eq!(terminal["credentials"]["issue"], serde_json::Value::Null);
    assert!(persistence.store.load().unwrap().is_none());
    assert!(!persistence.blocked().unwrap());
}

#[tokio::test]
async fn credential_attempt_does_not_publish_before_install() {
    for method in ["basic", "oauth"] {
        let dir = TempDir::new(&format!("275-attempt-order-{method}"));
        let root = &dir.0;
        let state = JiraSession::default();
        let persistence = std::sync::Arc::new(JiraPersistence {
            store: std::sync::Arc::new(MemoryStore(Mutex::new(None))),
            block_path: root.join("jira-restore-blocked"),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        });
        *lock_field(&state.persistence) = Some(persistence.clone());
        {
            let mut cell = lock_field(&state.session);
            cell.restore_attempted = true;
            cell.credentials.restore_pending = true;
            cell.credentials.save_pending = true;
        }
        let gate = persistence.gate.clone().lock_owned().await;
        let (observer, updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, observer);
        let pending = session_snapshot(&lock_field(&state.session));
        assert!(!pending.connected);
        assert!(!pending.credentials.restore_pending);
        assert!(!pending.credentials.save_pending);
        assert!(matches!(
            pending.credentials.issue,
            Some(CredentialIssue::Interrupted)
        ));
        assert!(
            updates.try_recv().is_err(),
            "attempt must not send before install"
        );
        let session = if method == "basic" {
            Session::Basic {
                site: "second.atlassian.net".into(),
                email: "b@example.test".into(),
                token: "synthetic-b".into(),
                account: JiraAccount::default(),
            }
        } else {
            Session::OAuth {
                cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".into(),
                access: "synthetic-oauth-b".into(),
                site_url: "second.atlassian.net".into(),
                account: JiraAccount::default(),
                refresh: None,
                expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
                renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
                generation: 0,
                attempt: 0,
                last_result: None,
                timer_enabled: false,
                renewal: None,
            }
        };
        install_for_test(&state, mine, session).await.unwrap();
        let installed = session_snapshot(&lock_field(&state.session));
        assert!(installed.connected);
        assert_eq!(installed.method, Some(method));
        assert!(!installed.credentials.restore_pending);
        assert!(installed.credentials.issue.is_none());
        let pending = updates
            .recv_timeout(Duration::from_secs(5))
            .expect("installed status follows the silent credential attempt");
        assert_eq!(pending["connected"], true);
        assert_eq!(pending["site"], "second.atlassian.net");
        assert_eq!(pending["method"], method);
        assert_eq!(pending["credentials"]["remembered"], false);
        assert_eq!(pending["credentials"]["savePending"], method == "basic");
        assert_eq!(pending["credentials"]["cleanupPending"], method == "oauth");
        assert_eq!(pending["credentials"]["issue"], serde_json::Value::Null);
        assert!(
            updates.try_recv().is_err(),
            "store completion is held by the native gate"
        );
        drop(gate);
        let terminal = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(terminal["method"], method);
        assert_eq!(terminal["credentials"]["restorePending"], false);
        let expected_issue = if method == "oauth" {
            serde_json::json!("not-issued")
        } else {
            serde_json::Value::Null
        };
        assert_eq!(terminal["credentials"]["issue"], expected_issue);
    }
}

#[tokio::test]
async fn connection_install_preserves_latest_status_observer() {
    for (name, method, save_refused) in [
        ("basic-saved", "basic", false),
        ("basic-refused", "basic", true),
        ("oauth-cleanup", "oauth", false),
    ] {
        let dir = TempDir::new(&format!("275-latest-install-{name}"));
        let root = &dir.0;
        let app = tauri::test::mock_app();
        assert!(app.manage(JiraSession::default()));
        let state = app.state::<JiraSession>();
        let saved = (method == "oauth").then(|| {
            jira_credentials::encode_record(
                "first.atlassian.net".into(),
                "a@example.test".into(),
                "synthetic-a".into(),
            )
            .unwrap()
        });
        let store: std::sync::Arc<dyn crate::jira_credentials::CredentialStore> = if save_refused {
            std::sync::Arc::new(RejectingStore(Mutex::new(None)))
        } else {
            std::sync::Arc::new(MemoryStore(Mutex::new(saved)))
        };
        let persistence = std::sync::Arc::new(JiraPersistence {
            store,
            block_path: root.join("jira-restore-blocked"),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        });
        *lock_field(&state.persistence) = Some(persistence.clone());
        lock_field(&state.session).restore_attempted = true;
        let gate = persistence.gate.clone().lock_owned().await;
        let (first_observer, first_updates) = test_status_channel();
        let mine = begin_credential_attempt(&state, first_observer);
        let (latest_observer, latest_updates) = test_status_channel();
        let snapshot = jira_session_status(app.state(), latest_observer)
            .await
            .unwrap();
        assert!(!snapshot.connected, "{name}");
        let session = if method == "basic" {
            Session::Basic {
                site: "second.atlassian.net".into(),
                email: "b@example.test".into(),
                token: "synthetic-b".into(),
                account: JiraAccount::default(),
            }
        } else {
            Session::OAuth {
                cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".into(),
                access: "synthetic-oauth-b".into(),
                site_url: "second.atlassian.net".into(),
                account: JiraAccount::default(),
                refresh: None,
                expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
                renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
                generation: 0,
                attempt: 0,
                last_result: None,
                timer_enabled: false,
                renewal: None,
            }
        };
        let installed = install_for_test(&state, mine, session).await.unwrap();
        assert!(
            installed.save_pending || installed.cleanup_pending,
            "{name}"
        );
        let pending = latest_updates
            .recv_timeout(Duration::from_secs(5))
            .expect("newest subscriber receives installed status before storage completes");
        assert_eq!(pending["connected"], true, "{name}");
        assert_eq!(pending["site"], "second.atlassian.net", "{name}");
        assert_eq!(pending["method"], method, "{name}");
        assert_eq!(pending["credentials"]["remembered"], false, "{name}");
        assert_eq!(
            pending["credentials"]["savePending"],
            method == "basic",
            "{name}"
        );
        assert_eq!(
            pending["credentials"]["cleanupPending"],
            method == "oauth",
            "{name}"
        );
        assert_eq!(
            pending["credentials"]["issue"],
            serde_json::Value::Null,
            "{name}"
        );
        assert!(
            latest_updates.try_recv().is_err(),
            "storage is held for {name}"
        );
        drop(gate);
        if save_refused {
            let failure = latest_updates
                .recv_timeout(Duration::from_secs(5))
                .expect("newest subscriber receives save refusal");
            assert_eq!(failure["credentials"]["issue"], "unavailable");
            assert_eq!(failure["credentials"]["cleanupPending"], true);
        }
        let terminal = latest_updates
            .recv_timeout(Duration::from_secs(5))
            .expect("newest status subscriber receives credential outcome");
        assert_eq!(terminal["connected"], true, "{name}");
        assert_eq!(terminal["method"], method, "{name}");
        assert_eq!(
            terminal["credentials"]["remembered"],
            name == "basic-saved",
            "{name}"
        );
        assert_eq!(terminal["credentials"]["savePending"], false, "{name}");
        assert_eq!(terminal["credentials"]["cleanupPending"], false, "{name}");
        let expected_issue = if save_refused {
            serde_json::json!("unavailable")
        } else if method == "oauth" {
            serde_json::json!("not-issued")
        } else {
            serde_json::Value::Null
        };
        assert_eq!(terminal["credentials"]["issue"], expected_issue, "{name}");
        if method == "oauth" {
            assert!(persistence.store.load().unwrap().is_none());
        }
        assert!(
            first_updates.try_recv().is_err(),
            "obsolete subscriber must not receive {name} completion"
        );
    }
}

#[tokio::test]
async fn restore_completion_reaches_the_latest_status_observer() {
    for (name, has_item, blocked, auth_error, connected, issue, auth_count) in [
        ("success", true, false, None, true, None, 1),
        ("no-item", false, false, None, false, None, 0),
        (
            "blocked",
            true,
            true,
            None,
            false,
            Some("incomplete-forget"),
            0,
        ),
        ("corrupt", true, false, None, false, Some("corrupt"), 0),
        (
            "rejected",
            true,
            false,
            Some(JiraFailure::AuthFailed),
            false,
            Some("auth-failed"),
            1,
        ),
        (
            "forbidden",
            true,
            false,
            Some(JiraFailure::Forbidden),
            false,
            Some("forbidden"),
            1,
        ),
        (
            "network",
            true,
            false,
            Some(JiraFailure::NetworkError {
                endpoint: "/myself",
            }),
            false,
            Some("network"),
            1,
        ),
    ] {
        let saved = if name == "corrupt" {
            b"not a saved Jira record".to_vec()
        } else {
            jira_credentials::encode_record(
                "first.atlassian.net".into(),
                "a@example.test".into(),
                "synthetic-a".into(),
            )
            .unwrap()
        };
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(has_item.then_some(saved))));
        let dir = TempDir::new(&format!("275-latest-restore-{name}"));
        let root = &dir.0;
        assert!(
            root.is_dir(),
            "positive fixture requires an app-data parent"
        );
        let state = std::sync::Arc::new(JiraSession::default());
        let persistence = std::sync::Arc::new(JiraPersistence {
            store,
            block_path: root.join("jira-restore-blocked"),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        });
        if blocked {
            jira_credentials::establish_restore_block(&persistence.block_path).unwrap();
        }
        *lock_field(&state.persistence) = Some(persistence.clone());
        let authentications = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls = authentications.clone();
        *lock_field(&state.myself_for_test) =
            Some(std::sync::Arc::new(move |site, email, token| {
                assert_eq!(
                    (site, email, token),
                    ("first.atlassian.net", "a@example.test", "synthetic-a")
                );
                calls.fetch_add(1, Ordering::SeqCst);
                match &auth_error {
                    Some(error) => Err(*error),
                    None => Ok(JiraAccount {
                        id: "synthetic-account-id".into(),
                        name: "First".into(),
                    }),
                }
            }));
        let gate = persistence.gate.clone().lock_owned().await;
        let (first_observer, first_updates) = test_status_channel();
        lock_field(&state.session).observer = Some(first_observer);
        let first_state = state.clone();
        let first =
            tauri::async_runtime::spawn(async move { restore_saved_once(&first_state).await });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !lock_field(&state.session).restore_attempted {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("first restore starts while the store gate is held");
        let initial = first_updates
            .recv_timeout(Duration::from_secs(5))
            .expect("initial observer receives pending progress");
        assert_eq!(initial["connected"], false, "{name}");
        assert_eq!(initial["credentials"]["restorePending"], true, "{name}");
        let (latest_observer, latest_updates) = test_status_channel();
        lock_field(&state.session).observer = Some(latest_observer);
        tokio::time::timeout(Duration::from_secs(5), restore_saved_once(&state))
            .await
            .expect("second status request returns before the store is released");
        let pending = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
        assert_eq!(pending["connected"], false, "{name}");
        assert_eq!(pending["credentials"]["restorePending"], true, "{name}");
        drop(gate);
        first.await.unwrap();
        let terminal = latest_updates
            .recv_timeout(Duration::from_secs(5))
            .expect("latest observer receives restore completion");
        assert_eq!(terminal["connected"], connected, "{name}");
        assert_eq!(terminal["credentials"]["restorePending"], false, "{name}");
        assert_eq!(terminal["credentials"]["remembered"], connected, "{name}");
        assert_eq!(
            terminal["credentials"]["issue"],
            serde_json::to_value(issue).unwrap(),
            "{name}"
        );
        assert_eq!(authentications.load(Ordering::SeqCst), auth_count, "{name}");
        assert!(
            first_updates.try_recv().is_err(),
            "initial observer must not receive terminal status in {name}"
        );
    }
}

#[tokio::test]
async fn unreadable_restore_block_reports_filesystem_without_authentication() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let dir = TempDir::new("275-unreadable-block");
    let root = &dir.0;
    let parent_file = root.join("not-a-directory");
    std::fs::write(&parent_file, []).unwrap();
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved)))),
        block_path: parent_file.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let authentications = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = authentications.clone();
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "wrong".into(),
        })
    }));
    restore_saved_once(&state).await;
    let status = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(status["credentials"]["issue"], "filesystem");
    assert_eq!(status["credentials"]["cleanupPending"], false);
    assert_eq!(status["connected"], false);
    assert_eq!(authentications.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn disconnect_supersedes_pending_restore_notifications() {
    let (entered, seen) = std::sync::mpsc::channel();
    let (release, waiting) = std::sync::mpsc::channel();
    let (delete_entered, delete_seen) = std::sync::mpsc::channel();
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(LoadBarrierStore {
        first: AtomicBool::new(true),
        entered,
        release: Mutex::new(waiting),
        delete_entered,
        item: Mutex::new(Some(saved)),
    });
    let dir = TempDir::new("275-disconnect-restore");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let state = std::sync::Arc::new(JiraSession::default());
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("superseded restore must not authenticate")
    }));
    let (first_observer, first_updates) = test_status_channel();
    lock_field(&state.session).observer = Some(first_observer);
    let restore_state = state.clone();
    let first =
        tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
    seen.recv_timeout(Duration::from_secs(5))
        .expect("restore reached held native load");
    let initial = first_updates
        .recv_timeout(Duration::from_secs(5))
        .expect("initial observer receives pending progress");
    assert_eq!(initial["credentials"]["restorePending"], true);
    let (latest_observer, latest_updates) = test_status_channel();
    lock_field(&state.session).observer = Some(latest_observer.clone());
    tokio::time::timeout(Duration::from_secs(5), restore_saved_once(&state))
        .await
        .expect("second status request returns while restore is held");
    let pending = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(pending["credentials"]["restorePending"], true);
    let disconnected = disconnect_session(&state, latest_observer).await.unwrap();
    assert!(!disconnected.connected);
    assert!(!disconnected.credentials.restore_pending);
    assert!(disconnected.credentials.cleanup_pending);
    release.send(()).unwrap();
    first.await.unwrap();
    delete_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("disconnect cleanup follows held load");
    let terminal = latest_updates
        .recv_timeout(Duration::from_secs(5))
        .expect("disconnect cleanup completes");
    assert_eq!(terminal["connected"], false);
    assert_eq!(terminal["credentials"]["restorePending"], false);
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert!(
        latest_updates.try_recv().is_err(),
        "obsolete restore must not publish after disconnect"
    );
    assert!(
        first_updates.try_recv().is_err(),
        "obsolete first observer must remain silent"
    );
    assert!(lock_field(&state.session).current.is_none());
}

#[test]
fn stale_finish_restore_cannot_update_or_notify_disconnected_epoch() {
    let (observer, updates) = test_status_channel();
    let cell = std::sync::Arc::new(Mutex::new(SessionCell {
        epoch: 2,
        credentials: CredentialStatus {
            cleanup_pending: true,
            issue: Some(CredentialIssue::IncompleteForget),
            ..CredentialStatus::default()
        },
        restore_attempted: true,
        observer: Some(observer),
        ..SessionCell::default()
    }));
    let before = serde_json::to_value(session_snapshot(&lock_field(&cell))).unwrap();
    assert_eq!(before["connected"], false);
    assert_eq!(before["credentials"]["cleanupPending"], true);
    let mut stale_update_ran = false;
    finish_restore(&cell, 1, |current| {
        stale_update_ran = true;
        current.current = Some(Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        });
        current.credentials.remembered = true;
        current.credentials.cleanup_pending = false;
        current.credentials.issue = None;
    });
    assert!(
        !stale_update_ran,
        "stale restore must not write the newer cell"
    );
    let after = serde_json::to_value(session_snapshot(&lock_field(&cell))).unwrap();
    assert_eq!(after, before, "newer disconnected status must stay intact");
    assert_eq!(lock_field(&cell).epoch, 2);
    assert!(
        matches!(
            updates.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty)
        ),
        "stale restore must not notify the latest observer"
    );
}

#[tokio::test]
async fn superseded_store_completion_cannot_clear_the_restore_block() {
    let (save_entered, save_seen) = std::sync::mpsc::channel();
    let (save_release, save_wait) = std::sync::mpsc::channel();
    let (delete_entered, delete_seen) = std::sync::mpsc::channel();
    let (delete_release, delete_wait) = std::sync::mpsc::channel();
    let store = std::sync::Arc::new(SaveDeleteBarrierStore {
        save_entered,
        save_release: Mutex::new(save_wait),
        delete_entered,
        delete_release: Mutex::new(delete_wait),
        item: Mutex::new(None),
    });
    let dir = TempDir::new("275-stale-finalizer");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let block = root.join("jira-restore-blocked");
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: block.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let mine = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    install_for_test(
        &state,
        mine,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    save_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("A save entered");
    let (observer, terminal) = test_status_channel();
    let disconnected = disconnect_session(&state, observer).await.unwrap();
    assert!(disconnected.credentials.cleanup_pending);
    save_release.send(()).unwrap();
    delete_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup queued after A");
    assert!(
        block.is_file(),
        "stale A save must not remove disconnect's block"
    );
    delete_release.send(()).unwrap();
    let final_status = terminal
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup completion");
    assert_eq!(final_status["credentials"]["cleanupPending"], false);
    assert!(!block.exists());
}

#[tokio::test]
async fn queued_cleanup_cannot_delete_a_newer_saved_connection() {
    let (entered, seen) = std::sync::mpsc::channel();
    let (release, waiting) = std::sync::mpsc::channel();
    let store = std::sync::Arc::new(FirstSaveBarrierStore {
        first: AtomicBool::new(true),
        entered,
        release: Mutex::new(waiting),
        item: Mutex::new(None),
        deletes: std::sync::atomic::AtomicUsize::new(0),
    });
    let dir = TempDir::new("275-queued-cleanup");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let block = root.join("jira-restore-blocked");
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: block.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let first_epoch = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    install_for_test(
        &state,
        first_epoch,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    seen.recv_timeout(Duration::from_secs(5))
        .expect("A save entered");
    let (disconnect_observer, _updates) = test_status_channel();
    disconnect_session(&state, disconnect_observer)
        .await
        .unwrap();
    let second_epoch = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    let (observer, terminal) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    install_for_test(
        &state,
        second_epoch,
        Session::Basic {
            site: "second.atlassian.net".into(),
            email: "b@example.test".into(),
            token: "synthetic-b".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed = terminal.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    release.send(()).unwrap();
    let status = terminal
        .recv_timeout(Duration::from_secs(5))
        .expect("B saved");
    assert_eq!(status["credentials"]["remembered"], true);
    assert_eq!(
        store.deletes.load(Ordering::SeqCst),
        0,
        "stale cleanup must not delete B"
    );
    let Ok(jira_credentials::Saved::Basic(saved)) =
        jira_credentials::decode_saved(&lock_field(&store.item).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(
        (
            saved.site.as_str(),
            saved.email.as_str(),
            saved.token.as_str()
        ),
        ("second.atlassian.net", "b@example.test", "synthetic-b")
    );
    assert!(!block.exists());
}

struct LoadBarrierStore {
    first: AtomicBool,
    entered: std::sync::mpsc::Sender<()>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
    delete_entered: std::sync::mpsc::Sender<()>,
    item: Mutex<Option<Vec<u8>>>,
}

impl crate::jira_credentials::CredentialStore for LoadBarrierStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        if self.first.swap(false, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            lock_field(&self.release).recv().unwrap();
        }
        Ok(lock_field(&self.item).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        *lock_field(&self.item) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        self.delete_entered.send(()).unwrap();
        *lock_field(&self.item) = None;
        Ok(())
    }
}

#[tokio::test]
async fn status_after_disconnect_does_not_wait_for_an_old_restore_prompt() {
    let (entered, seen) = std::sync::mpsc::channel();
    let (release, waiting) = std::sync::mpsc::channel();
    let (delete_entered, delete_seen) = std::sync::mpsc::channel();
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(LoadBarrierStore {
        first: AtomicBool::new(true),
        entered,
        release: Mutex::new(waiting),
        delete_entered,
        item: Mutex::new(Some(saved)),
    });
    let dir = TempDir::new("275-status");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let state = std::sync::Arc::new(JiraSession::default());
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("old restore must not authenticate after disconnect")
    }));
    let restore_state = state.clone();
    let first_status =
        tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
    seen.recv_timeout(Duration::from_secs(5))
        .expect("restore entered native load");
    let (observer, terminal) = test_status_channel();
    disconnect_session(&state, observer).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), restore_saved_once(&state))
        .await
        .expect("later status must snapshot without waiting on old prompt");
    assert!(lock_field(&state.session).current.is_none());
    release.send(()).unwrap();
    first_status.await.unwrap();
    delete_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup enters after old load");
    terminal
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup completes");
    assert!(lock_field(&state.session).current.is_none());
}

#[tokio::test]
async fn native_worker_owns_serialization_until_the_store_call_returns() {
    let (entered, seen) = std::sync::mpsc::channel();
    let (release, waiting) = std::sync::mpsc::channel();
    let (delete_entered, delete_seen) = std::sync::mpsc::channel();
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(LoadBarrierStore {
        first: AtomicBool::new(true),
        entered,
        release: Mutex::new(waiting),
        delete_entered,
        item: Mutex::new(Some(saved)),
    });
    let dir = TempDir::new("275-worker");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let state = std::sync::Arc::new(JiraSession::default());
    let persistence = std::sync::Arc::new(JiraPersistence {
        store,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("superseded restore must not reach Jira")
    }));
    let restore_state = state.clone();
    let caller =
        tauri::async_runtime::spawn(async move { restore_saved_once(&restore_state).await });
    seen.recv_timeout(Duration::from_secs(5))
        .expect("native load entered");
    caller.abort();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), caller)
            .await
            .expect("aborted waiter must settle before the held native load")
            .is_err(),
        "the async waiter must finish cancelling before gate ownership is checked"
    );
    assert!(
        persistence.gate.clone().try_lock_owned().is_err(),
        "aborted caller must not drop native worker's gate"
    );
    let (observer, terminal) = test_status_channel();
    let disconnected = disconnect_session(&state, observer).await.unwrap();
    assert!(disconnected.credentials.cleanup_pending);
    assert!(matches!(
        delete_seen.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    ));
    release.send(()).unwrap();
    delete_seen
        .recv_timeout(Duration::from_secs(5))
        .expect("queued delete enters after native load");
    let status = terminal
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup complete");
    assert_eq!(status["credentials"]["cleanupPending"], false);
    assert!(lock_field(&state.session).current.is_none());
}

struct BlockingStore {
    entered: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
    item: Mutex<Option<Vec<u8>>>,
}

impl crate::jira_credentials::CredentialStore for BlockingStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(lock_field(&self.item).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        if let Some(sender) = lock_field(&self.entered).take() {
            sender.send(()).unwrap();
        }
        lock_field(&self.release).recv().unwrap();
        *lock_field(&self.item) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        *lock_field(&self.item) = None;
        Ok(())
    }
}

#[tokio::test]
async fn disconnect_revokes_memory_while_the_store_prompt_is_pending() {
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let store = std::sync::Arc::new(BlockingStore {
        entered: Mutex::new(Some(entered_tx)),
        release: Mutex::new(release_rx),
        item: Mutex::new(None),
    });
    let dir = TempDir::new("275-prompt");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let mine = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    let (installed_observer, installed_updates) = test_status_channel();
    lock_field(&state.session).observer = Some(installed_observer);
    install_for_test(
        &state,
        mine,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("store call entered");
    let installed = installed_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["site"], "first.atlassian.net");
    assert_eq!(installed["method"], "basic");
    assert_eq!(installed["credentials"]["savePending"], true);
    let (observer, terminal) = test_status_channel();
    let disconnected =
        tokio::time::timeout(Duration::from_secs(5), disconnect_session(&state, observer))
            .await
            .expect("disconnect cannot wait on prompt")
            .unwrap();
    assert!(!disconnected.connected);
    assert!(disconnected.credentials.cleanup_pending);
    assert!(lock_field(&state.session).current.is_none());
    assert!(root.join("jira-restore-blocked").is_file());
    release_tx.send(()).unwrap();
    let cleared = terminal
        .recv_timeout(Duration::from_secs(5))
        .expect("cleanup completes after the store prompt");
    assert_eq!(cleared["connected"], false);
    assert_eq!(cleared["credentials"]["cleanupPending"], false);
    assert!(lock_field(&state.session).current.is_none());
    assert!(lock_field(&store.item).is_none());
    assert!(installed_updates.try_recv().is_err());
}

#[tokio::test]
async fn disconnect_attempts_deletion_when_restore_block_fails() {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
    let dir = TempDir::new("275-disconnect-block-failure");
    let obstruction = dir.0.join("obstruction");
    std::fs::write(&obstruction, b"ordinary file obstructing app-data parent").unwrap();
    let state = JiraSession::default();
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: obstruction.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    let gate = persistence.gate.clone().lock_owned().await;
    let (observer, terminal) = test_status_channel();
    let disconnected = disconnect_session(&state, observer).await.unwrap();
    assert!(!disconnected.connected);
    assert!(lock_field(&state.session).current.is_none());
    let initial = serde_json::to_value(&disconnected).unwrap();
    assert_eq!(initial["credentials"]["cleanupPending"], true);
    assert_eq!(initial["credentials"]["issue"], "restore-block-failed");
    assert!(
        lock_field(&store.0).is_some(),
        "delete waits for the native gate"
    );
    drop(gate);
    let failed_cleanup = terminal.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        failed_cleanup["credentials"]["issue"],
        "restore-block-failed"
    );
    assert_eq!(failed_cleanup["credentials"]["cleanupPending"], true);
    assert!(lock_field(&store.0).is_none(), "verified delete retires A");
    std::fs::remove_file(&obstruction).unwrap();
    std::fs::create_dir(&obstruction).unwrap();
    let (retry_observer, retry_terminal) = test_status_channel();
    disconnect_session(&state, retry_observer).await.unwrap();
    let cleared = retry_terminal.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(cleared["credentials"]["cleanupPending"], false);
    assert_eq!(cleared["credentials"]["issue"], serde_json::Value::Null);
    assert!(!persistence.block_path.exists());

    let refused = std::sync::Arc::new(ReplacementFailureStore {
        item: Mutex::new(Some(
            jira_credentials::encode_record(
                "first.atlassian.net".into(),
                "a@example.test".into(),
                "synthetic-a".into(),
            )
            .unwrap(),
        )),
        save_fault: Mutex::new(ReplacementSaveFault::None),
        readback_fault: AtomicBool::new(false),
        reject_delete: AtomicBool::new(true),
        reject_delete_readback: AtomicBool::new(false),
        delete_calls: std::sync::atomic::AtomicUsize::new(0),
        held_delete: Mutex::new(None),
    });
    let dir = TempDir::new("275-disconnect-store-refusal");
    let obstruction = dir.0.join("obstruction");
    std::fs::write(&obstruction, b"ordinary file obstructing app-data parent").unwrap();
    let refused_state = JiraSession::default();
    *lock_field(&refused_state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: refused.clone(),
        block_path: obstruction.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let (observer, updates) = test_status_channel();
    let initial = disconnect_session(&refused_state, observer).await.unwrap();
    let initial = serde_json::to_value(initial).unwrap();
    assert_eq!(initial["credentials"]["issue"], "restore-block-failed");
    let refused_status = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(refused_status["credentials"]["cleanupPending"], true);
    assert_eq!(
        refused_status["credentials"]["issue"],
        "restore-block-failed"
    );
    assert!(
        lock_field(&refused.item).is_some(),
        "store refusal leaves A unverified"
    );
    std::fs::remove_file(&obstruction).unwrap();
    std::fs::create_dir(&obstruction).unwrap();
    refused.reject_delete.store(false, Ordering::SeqCst);
    let (retry_observer, retry_updates) = test_status_channel();
    disconnect_session(&refused_state, retry_observer)
        .await
        .unwrap();
    let cleared = retry_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(cleared["credentials"]["cleanupPending"], false);
    assert!(lock_field(&refused.item).is_none());
}

#[tokio::test]
async fn failed_barrier_cleanup_drains_a_late_save() {
    let (save_entered, save_seen) = std::sync::mpsc::channel();
    let (save_release, save_wait) = std::sync::mpsc::channel();
    let (delete_entered, delete_seen) = std::sync::mpsc::channel();
    let (delete_release, delete_wait) = std::sync::mpsc::channel();
    let store = std::sync::Arc::new(SaveDeleteBarrierStore {
        save_entered,
        save_release: Mutex::new(save_wait),
        delete_entered,
        delete_release: Mutex::new(delete_wait),
        item: Mutex::new(None),
    });
    let dir = TempDir::new("275-late-save-block-failure");
    let root = dir.0.join("app-data");
    std::fs::create_dir_all(&root).unwrap();
    let state = JiraSession::default();
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    let (save_observer, save_updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, save_observer);
    install_for_test(
        &state,
        mine,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed = save_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["credentials"]["savePending"], true);
    save_seen.recv_timeout(Duration::from_secs(5)).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    std::fs::write(&root, b"ordinary file obstructing app-data parent").unwrap();
    let (observer, terminal) = test_status_channel();
    let disconnected = disconnect_session(&state, observer).await.unwrap();
    let initial = serde_json::to_value(&disconnected).unwrap();
    assert_eq!(initial["credentials"]["issue"], "restore-block-failed");
    assert_eq!(initial["credentials"]["cleanupPending"], true);
    assert!(!disconnected.connected);
    assert!(lock_field(&state.session).current.is_none());
    assert!(
        delete_seen.try_recv().is_err(),
        "delete waits for old native save"
    );
    save_release.send(()).unwrap();
    delete_seen.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(
        lock_field(&store.item).is_some(),
        "A was saved before cleanup entered"
    );
    assert!(
        save_updates.try_recv().is_err(),
        "old save cannot notify new session"
    );
    delete_release.send(()).unwrap();
    let outcome = terminal.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(outcome["credentials"]["issue"], "restore-block-failed");
    assert_eq!(outcome["credentials"]["cleanupPending"], true);
    assert!(lock_field(&store.item).is_none(), "late A is removed");
    std::fs::remove_file(&root).unwrap();
    std::fs::create_dir(&root).unwrap();
    let (retry_observer, retry_updates) = test_status_channel();
    disconnect_session(&state, retry_observer).await.unwrap();
    delete_seen.recv_timeout(Duration::from_secs(5)).unwrap();
    delete_release.send(()).unwrap();
    let cleared = retry_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(cleared["credentials"]["cleanupPending"], false);
    let fresh = JiraSession::default();
    *lock_field(&fresh.persistence) = Some(persistence);
    *lock_field(&fresh.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        panic!("deleted A must not authenticate")
    }));
    restore_saved_once(&fresh).await;
    assert!(lock_field(&fresh.session).current.is_none());
}

#[tokio::test]
async fn failed_barrier_cleanup_cannot_delete_a_newer_session() {
    let saved_a = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let (unused_entered, _unused_seen) = std::sync::mpsc::channel();
    let (_unused_release, waiting) = std::sync::mpsc::channel();
    let store = std::sync::Arc::new(FirstSaveBarrierStore {
        first: AtomicBool::new(false),
        entered: unused_entered,
        release: Mutex::new(waiting),
        item: Mutex::new(Some(saved_a)),
        deletes: std::sync::atomic::AtomicUsize::new(0),
    });
    let dir = TempDir::new("275-failed-barrier-newer");
    let root = dir.0.join("obstruction");
    std::fs::write(&root, b"ordinary file obstructing app-data parent").unwrap();
    let state = JiraSession::default();
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    *lock_field(&state.persistence) = Some(persistence.clone());
    let gate = persistence.gate.clone().lock_owned().await;
    let (old_observer, old_updates) = test_status_channel();
    let disconnected = disconnect_session(&state, old_observer).await.unwrap();
    let initial = serde_json::to_value(&disconnected).unwrap();
    assert_eq!(initial["credentials"]["issue"], "restore-block-failed");
    let old_epoch = lock_field(&state.session).epoch;
    let second_queue = queue_delete_with_launcher(
        state.session.clone(),
        persistence.clone(),
        old_epoch,
        None,
        None,
        launch_delete_worker,
    );
    std::fs::remove_file(&root).unwrap();
    std::fs::create_dir(&root).unwrap();
    let (new_observer, new_updates) = test_status_channel();
    let mine = begin_credential_attempt(&state, new_observer);
    install_for_test(
        &state,
        mine,
        Session::Basic {
            site: "second.atlassian.net".into(),
            email: "b@example.test".into(),
            token: "synthetic-b".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed = new_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    drop(gate);
    second_queue.await.unwrap();
    let saved_status = new_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(saved_status["credentials"]["remembered"], true);
    tokio::time::timeout(Duration::from_secs(5), async {
        while std::sync::Arc::strong_count(&persistence) != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both queued cleanup and new save release their persistence handles");
    assert!(
        old_updates.try_recv().is_err(),
        "superseded cleanup cannot notify"
    );
    assert_eq!(
        store.deletes.load(Ordering::SeqCst),
        0,
        "old queued cleanup cannot call delete after C install"
    );
    let Ok(jira_credentials::Saved::Basic(record)) =
        jira_credentials::decode_saved(&lock_field(&store.item).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(
        (
            record.site.as_str(),
            record.email.as_str(),
            record.token.as_str()
        ),
        ("second.atlassian.net", "b@example.test", "synthetic-b")
    );
    assert!(lock_field(&state.session).current.is_some());
}

struct CountedDeleteStore {
    item: Mutex<Option<Vec<u8>>>,
    calls: std::sync::atomic::AtomicUsize,
}

impl crate::jira_credentials::CredentialStore for CountedDeleteStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(lock_field(&self.item).clone())
    }
    fn save(&self, _bytes: &[u8]) -> Result<(), CredentialIssue> {
        panic!("cleanup worker must not save")
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *lock_field(&self.item) = None;
        Ok(())
    }
}

#[tokio::test]
async fn failed_barrier_cleanup_preserves_restart_risk_when_worker_launch_fails() {
    for (name, issue, expected) in [
        (
            "unprotected",
            Some(CredentialIssue::RestoreBlockFailed),
            "restore-block-failed",
        ),
        ("protected", None, "incomplete-forget"),
    ] {
        let store = std::sync::Arc::new(CountedDeleteStore {
            item: Mutex::new(Some(
                jira_credentials::encode_record(
                    "first.atlassian.net".into(),
                    "a@example.test".into(),
                    "synthetic-a".into(),
                )
                .unwrap(),
            )),
            calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let dir = TempDir::new(&format!("275-delete-launch-{name}"));
        let root = &dir.0;
        let persistence = std::sync::Arc::new(JiraPersistence {
            store: store.clone(),
            block_path: root.join("jira-restore-blocked"),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: isolated_test_owner(),
        });
        let state = JiraSession::default();
        let (observer, updates) = test_status_channel();
        let mine = {
            let mut cell = lock_field(&state.session);
            cell.epoch += 1;
            cell.restore_attempted = true;
            cell.observer = Some(observer);
            cell.credentials.cleanup_pending = true;
            cell.credentials.issue = issue;
            cell.epoch
        };
        queue_delete_with_launcher(
            state.session.clone(),
            persistence.clone(),
            mine,
            None,
            None,
            refuse_delete_worker_launch,
        )
        .await
        .unwrap();
        let status = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(status["credentials"]["issue"], expected);
        assert_eq!(status["credentials"]["cleanupPending"], true);
        assert!(!status["connected"].as_bool().unwrap());
        assert_eq!(store.calls.load(Ordering::SeqCst), 0);
        assert!(lock_field(&store.item).is_some());
        assert!(persistence.gate.clone().try_lock_owned().is_ok());
    }

    let store = std::sync::Arc::new(CountedDeleteStore {
        item: Mutex::new(None),
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let dir = TempDir::new("275-delete-launch-superseded");
    let root = &dir.0;
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    let state = JiraSession::default();
    let gate = persistence.gate.clone().lock_owned().await;
    let (old_observer, old_updates) = test_status_channel();
    let old_epoch = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.observer = Some(old_observer);
        cell.credentials.cleanup_pending = true;
        cell.credentials.issue = Some(CredentialIssue::RestoreBlockFailed);
        cell.epoch
    };
    let queued = queue_delete_with_launcher(
        state.session.clone(),
        persistence.clone(),
        old_epoch,
        None,
        None,
        refuse_delete_worker_launch,
    );
    let (new_observer, new_updates) = test_status_channel();
    {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.current = Some(Session::Basic {
            site: "second.atlassian.net".into(),
            email: "b@example.test".into(),
            token: "synthetic-b".into(),
            account: JiraAccount::default(),
        });
        cell.credentials = CredentialStatus::default();
        cell.observer = Some(new_observer);
    }
    drop(gate);
    queued.await.unwrap();
    assert!(old_updates.try_recv().is_err());
    assert!(new_updates.try_recv().is_err());
    assert_eq!(
        session_snapshot(&lock_field(&state.session))
            .site
            .as_deref(),
        Some("second.atlassian.net")
    );
    assert_eq!(store.calls.load(Ordering::SeqCst), 0);
    assert!(persistence.gate.clone().try_lock_owned().is_ok());
}

#[tokio::test]
async fn unavailable_store_preserves_session_only_connectivity() {
    let dir = TempDir::new("275-barrier-refusal");
    let barrier_root = dir.0.join("obstruction");
    std::fs::write(
        &barrier_root,
        b"ordinary file obstructing the marker directory",
    )
    .unwrap();
    let unopened = std::sync::Arc::new(MemoryStore(Mutex::new(None)));
    let refused = JiraSession::default();
    *lock_field(&refused.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: unopened.clone(),
        block_path: barrier_root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let attempted = {
        let mut cell = lock_field(&refused.session);
        cell.epoch += 1;
        cell.epoch
    };
    assert_eq!(
        install_for_test(
            &refused,
            attempted,
            Session::Basic {
                site: "first.atlassian.net".into(),
                email: "a@example.test".into(),
                token: "synthetic-a".into(),
                account: JiraAccount::default(),
            },
        )
        .await
        .err(),
        Some(JiraFailure::StorageBlockFailed)
    );
    assert!(
        lock_field(&unopened.0).is_none(),
        "the secure store cannot mutate before a durable marker"
    );
    assert!(lock_field(&refused.session).current.is_none());

    let state = JiraSession::default();
    let dir = TempDir::new("275-unavailable");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let store = std::sync::Arc::new(RejectingStore(Mutex::new(None)));
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let mine = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    let (observer, failed_first_save) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    let result = install_for_test(
        &state,
        mine,
        Session::Basic {
            site: "first.atlassian.net".into(),
            email: "a@example.test".into(),
            token: "synthetic-a".into(),
            account: JiraAccount::default(),
        },
    )
    .await;
    assert!(
        result.is_ok(),
        "validated sign-in remains usable while secure storage refuses"
    );
    assert!(matches!(
        lock_field(&state.session).current,
        Some(Session::Basic { .. })
    ));
    let installed = failed_first_save
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(installed["site"], "first.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(installed["credentials"]["issue"], serde_json::Value::Null);
    let first_status = failed_first_save
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(first_status["credentials"]["remembered"], false);
    assert_eq!(first_status["credentials"]["issue"], "unavailable");
    let prior = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    *lock_field(&store.0) = Some(prior);
    let newer = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.epoch
    };
    let (observer, failed_replacement) = test_status_channel();
    lock_field(&state.session).observer = Some(observer);
    install_for_test(
        &state,
        newer,
        Session::Basic {
            site: "second.atlassian.net".into(),
            email: "b@example.test".into(),
            token: "synthetic-b".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed = failed_replacement
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(installed["credentials"]["issue"], serde_json::Value::Null);
    let replacement_status = failed_replacement
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(replacement_status["site"], "second.atlassian.net");
    assert_eq!(replacement_status["credentials"]["remembered"], false);
    assert_eq!(replacement_status["credentials"]["issue"], "unavailable");
    assert_eq!(
        std::fs::metadata(root.join("jira-restore-blocked"))
            .unwrap()
            .len(),
        0
    );
    let fresh = JiraSession::default();
    *lock_field(&fresh.persistence) = lock_field(&state.persistence).clone();
    restore_saved_once(&fresh).await;
    assert!(
        lock_field(&fresh.session).current.is_none(),
        "the old saved account may not return after a failed replacement"
    );
    let Ok(jira_credentials::Saved::Basic(record)) =
        jira_credentials::decode_saved(&lock_field(&store.0).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(record.site, "first.atlassian.net");
}

#[tokio::test]
async fn failed_manual_replacement_deletes_the_previous_saved_identity() {
    for (name, fault, token, expected_issue) in [
        (
            "write",
            ReplacementSaveFault::Write,
            "synthetic-b".to_string(),
            "unavailable",
        ),
        (
            "readback",
            ReplacementSaveFault::Readback,
            "synthetic-b".to_string(),
            "readback",
        ),
        (
            "oversized",
            ReplacementSaveFault::None,
            "b".repeat(3_000),
            "too-large",
        ),
    ] {
        let (state, store, root) = replacement_fixture(name, fault);
        let (observer, updates) = test_status_channel();
        let initial = install_replacement_basic(
            &state,
            "second.atlassian.net",
            "b@example.test",
            token,
            observer,
        )
        .await;
        assert!(matches!(
            lock_field(&state.session).current,
            Some(Session::Basic { .. })
        ));
        assert!(!initial.remembered);
        let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(installed["site"], "second.atlassian.net", "{name}");
        assert_eq!(
            installed["credentials"]["savePending"], initial.save_pending,
            "{name}"
        );
        assert_eq!(
            installed["credentials"]["cleanupPending"], initial.cleanup_pending,
            "{name}"
        );
        let terminal = if initial.save_pending {
            let intermediate = updates.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(
                intermediate["credentials"]["cleanupPending"], true,
                "{name}: cleanup must start after failed save"
            );
            updates.recv_timeout(Duration::from_secs(5)).unwrap()
        } else {
            assert!(
                initial.cleanup_pending,
                "{name}: encoding refusal must queue cleanup"
            );
            updates.recv_timeout(Duration::from_secs(5)).unwrap()
        };
        assert_eq!(terminal["site"], "second.atlassian.net");
        assert_eq!(terminal["credentials"]["remembered"], false);
        assert_eq!(terminal["credentials"]["cleanupPending"], false);
        assert_eq!(terminal["credentials"]["issue"], expected_issue);
        assert!(
            lock_field(&store.item).is_none(),
            "{name}: old saved identity must be deleted"
        );
        assert!(!root.join("jira-restore-blocked").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn failed_manual_replacement_exposes_unconfirmed_cleanup() {
    for readback_failure in [false, true] {
        let (state, store, root) = replacement_fixture(
            if readback_failure {
                "delete-readback"
            } else {
                "delete"
            },
            ReplacementSaveFault::Write,
        );
        store
            .reject_delete
            .store(!readback_failure, Ordering::SeqCst);
        store
            .reject_delete_readback
            .store(readback_failure, Ordering::SeqCst);
        let (observer, updates) = test_status_channel();
        install_replacement_basic(
            &state,
            "second.atlassian.net",
            "b@example.test",
            "synthetic-b".into(),
            observer,
        )
        .await;
        let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(installed["site"], "second.atlassian.net");
        assert_eq!(installed["credentials"]["savePending"], true);
        let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(pending["credentials"]["cleanupPending"], true);
        let failed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(failed["credentials"]["cleanupPending"], true);
        assert_eq!(failed["credentials"]["remembered"], false);
        assert_eq!(failed["site"], "second.atlassian.net");
        assert!(root.join("jira-restore-blocked").exists());
        if !readback_failure {
            let Ok(jira_credentials::Saved::Basic(record)) =
                jira_credentials::decode_saved(&lock_field(&store.item).clone().unwrap())
            else {
                panic!("the store must hold a manual record");
            };
            assert_eq!(record.site, "first.atlassian.net");
        }
        store.reject_delete.store(false, Ordering::SeqCst);
        let (observer, cleared) = test_status_channel();
        disconnect_session(&state, observer).await.unwrap();
        let terminal = cleared.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(terminal["credentials"]["cleanupPending"], false);
        assert!(lock_field(&store.item).is_none());
        assert!(!root.join("jira-restore-blocked").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn replacement_cleanup_cannot_delete_a_newer_saved_identity() {
    let (state, store, root) = replacement_fixture("superseded", ReplacementSaveFault::Write);
    let (entered, entered_rx) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel();
    *lock_field(&store.held_delete) = Some((entered, release_rx));
    let (observer, old_updates) = test_status_channel();
    install_replacement_basic(
        &state,
        "second.atlassian.net",
        "b@example.test",
        "synthetic-b".into(),
        observer,
    )
    .await;
    let installed = old_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    let intermediate = old_updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(intermediate["credentials"]["cleanupPending"], true);
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    *lock_field(&store.save_fault) = ReplacementSaveFault::None;
    let (observer, current_updates) = test_status_channel();
    let next = install_replacement_basic(
        &state,
        "third.atlassian.net",
        "c@example.test",
        "synthetic-c".into(),
        observer,
    )
    .await;
    assert!(next.save_pending);
    let installed = current_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(installed["site"], "third.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(
        session_snapshot(&lock_field(&state.session))
            .site
            .as_deref(),
        Some("third.atlassian.net")
    );
    release.send(()).unwrap();
    let terminal = current_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(terminal["site"], "third.atlassian.net");
    assert_eq!(terminal["credentials"]["remembered"], true);
    let Ok(jira_credentials::Saved::Basic(record)) =
        jira_credentials::decode_saved(&lock_field(&store.item).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(record.site, "third.atlassian.net");
    assert!(!root.join("jira-restore-blocked").exists());
    assert!(
        old_updates.try_recv().is_err(),
        "obsolete B cleanup must not publish after C"
    );
    assert_eq!(
        store.delete_calls.load(Ordering::SeqCst),
        1,
        "B's delete was already entered while B was current"
    );
    std::fs::remove_dir_all(root).unwrap();

    let (state, store, root) =
        replacement_fixture("superseded-before-delete", ReplacementSaveFault::Write);
    let (entered, entered_rx) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel();
    let release_rx = Mutex::new(release_rx);
    let old_observer = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            let status: serde_json::Value =
                serde_json::from_str(&json).expect("B failure status JSON");
            if status["credentials"]["savePending"] == true {
                assert_eq!(status["site"], "second.atlassian.net");
                assert_eq!(status["credentials"]["cleanupPending"], false);
                return Ok(());
            }
            assert_eq!(status["credentials"]["cleanupPending"], true);
            entered.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
        Ok(())
    });
    let first = install_replacement_basic(
        &state,
        "second.atlassian.net",
        "b@example.test",
        "synthetic-b".into(),
        old_observer,
    )
    .await;
    assert!(first.save_pending);
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        store.delete_calls.load(Ordering::SeqCst),
        0,
        "B cleanup has not reached native deletion"
    );
    *lock_field(&store.save_fault) = ReplacementSaveFault::None;
    let (observer, current_updates) = test_status_channel();
    let next = install_replacement_basic(
        &state,
        "third.atlassian.net",
        "c@example.test",
        "synthetic-c".into(),
        observer,
    )
    .await;
    assert!(next.save_pending);
    let installed = current_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(installed["site"], "third.atlassian.net");
    assert_eq!(installed["credentials"]["savePending"], true);
    release.send(()).unwrap();
    let terminal = current_updates
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert_eq!(terminal["site"], "third.atlassian.net");
    assert_eq!(terminal["credentials"]["remembered"], true);
    assert_eq!(
        store.delete_calls.load(Ordering::SeqCst),
        0,
        "superseded B cleanup must not call the native store"
    );
    let Ok(jira_credentials::Saved::Basic(record)) =
        jira_credentials::decode_saved(&lock_field(&store.item).clone().unwrap())
    else {
        panic!("the store must hold a manual record");
    };
    assert_eq!(record.site, "third.atlassian.net");
    assert!(!root.join("jira-restore-blocked").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn failed_manual_replacement_reports_cleanup_before_a_held_delete() {
    for supersede in [false, true] {
        let (state, store, root) = replacement_fixture(
            if supersede { "held-superseded" } else { "held" },
            ReplacementSaveFault::Readback,
        );
        let (entered, entered_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        *lock_field(&store.held_delete) = Some((entered, release_rx));
        let (observer, updates) = test_status_channel();
        install_replacement_basic(
            &state,
            "second.atlassian.net",
            "b@example.test",
            "synthetic-b".into(),
            observer,
        )
        .await;
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(installed["site"], "second.atlassian.net");
        assert_eq!(installed["credentials"]["savePending"], true);
        let pending = updates.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(pending["connected"], true);
        assert_eq!(pending["site"], "second.atlassian.net");
        assert_eq!(pending["credentials"]["remembered"], false);
        assert_eq!(pending["credentials"]["savePending"], false);
        assert_eq!(pending["credentials"]["cleanupPending"], true);
        assert_eq!(pending["credentials"]["issue"], "readback");
        let cell = state.session.clone();
        let snapshot = tokio::time::timeout(
            Duration::from_secs(5),
            tauri::async_runtime::spawn_blocking(move || {
                serde_json::to_value(session_snapshot(&lock_field(&cell))).unwrap()
            }),
        )
        .await
        .expect("session status must not wait on store prompt")
        .unwrap();
        assert_eq!(snapshot["credentials"]["cleanupPending"], true);
        let later = if supersede {
            let (observer, updates) = test_status_channel();
            let disconnected = disconnect_session(&state, observer).await.unwrap();
            assert!(!disconnected.connected);
            Some(updates)
        } else {
            None
        };
        release.send(()).unwrap();
        let terminal = match later {
            Some(updates) => updates.recv_timeout(Duration::from_secs(5)).unwrap(),
            None => updates.recv_timeout(Duration::from_secs(5)).unwrap(),
        };
        assert_eq!(terminal["credentials"]["cleanupPending"], false);
        if supersede {
            assert_eq!(terminal["connected"], false);
            assert!(
                updates.try_recv().is_err(),
                "B cannot publish after Disconnect"
            );
        } else {
            assert_eq!(terminal["connected"], true);
            assert_eq!(terminal["credentials"]["issue"], "readback");
        }
        assert!(lock_field(&store.item).is_none());
        assert!(!root.join("jira-restore-blocked").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn jira_status_names_the_signed_in_account() {
    let dir = TempDir::new("2573-account");
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: std::sync::Arc::new(MemoryStore(Mutex::new(None))),
        block_path: dir.0.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&state.myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "Synthetic User".into(),
        })
    }));
    let (observer, _updates) = test_status_channel();
    jira_connect_impl(
        app.state(),
        "team.atlassian.net".into(),
        "private@example.test".into(),
        "synthetic-private-token".into(),
        observer,
    )
    .await
    .unwrap();
    let connected = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(connected["connected"], true);
    assert_eq!(connected["account"]["id"], "synthetic-account-id");
    assert_eq!(connected["account"]["name"], "Synthetic User");
    assert!(!connected.to_string().contains("synthetic-private-token"));
    assert!(!connected.to_string().contains("private@example.test"));

    let (delete_channel, _deleted) = test_status_channel();
    disconnect_session(&state, delete_channel).await.unwrap();
    let disconnected = serde_json::to_value(session_snapshot(&lock_field(&state.session))).unwrap();
    assert_eq!(disconnected["connected"], false);
    assert_eq!(disconnected["account"], serde_json::Value::Null);
}

#[tokio::test]
async fn credential_status_and_logs_never_disclose_saved_secrets() {
    if std::env::var_os("FLOWGAUGE_275_LOG_CHILD").is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "jira::session::tests::credential_status_and_logs_never_disclose_saved_secrets",
                "--nocapture",
            ])
            .env("FLOWGAUGE_275_LOG_CHILD", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "isolated credential log observer failed:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.lines().any(|line| line == "running 1 test"),
            "isolated credential log observer must run exactly one test:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.lines().any(|line| line
                .starts_with("test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; ")),
            "isolated credential log observer must pass exactly one test:\n{}\n{}",
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let capture = ProcessLogCapture::start();
    let state = JiraSession::default();
    {
        let mut cell = lock_field(&state.session);
        cell.current = Some(Session::Basic {
            site: "team.atlassian.net".into(),
            email: "private@example.test".into(),
            token: "synthetic-private-token".into(),
            account: JiraAccount::default(),
        });
    }
    let wire = serde_json::to_value(session_snapshot(&lock_field(&state.session)))
        .expect("status serializes");
    assert_eq!(wire["credentials"]["remembered"], false);
    assert_eq!(wire["credentials"]["savePending"], false);
    assert!(!wire.to_string().contains("synthetic-private-token"));
    assert!(!wire.to_string().contains("private@example.test"));
    let connect_wire = serde_json::to_string(&ConnectInfo {
        display_name: "Synthetic User".into(),
        credentials: CredentialStatus::default(),
    })
    .unwrap();
    assert!(!connect_wire.contains("synthetic-private-token"));
    assert!(!connect_wire.contains("private@example.test"));

    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = calls.clone();
    let corrupt = std::sync::Arc::new(MemoryStore(Mutex::new(Some(br#"{"version":1,"site":"attacker.example","email":"private@example.test","token":"synthetic-private-token"}"#.to_vec()))));
    let dir = TempDir::new("275-corrupt");
    let root = &dir.0;
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let fresh = JiraSession::default();
    *lock_field(&fresh.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: corrupt,
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    *lock_field(&fresh.myself_for_test) = Some(std::sync::Arc::new(move |_, _, _| {
        seen.fetch_add(1, Ordering::SeqCst);
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "wrong".into(),
        })
    }));
    restore_saved_once(&fresh).await;
    assert_eq!(
        calls.load(Ordering::SeqCst),
        0,
        "hostile saved records cannot reach Jira"
    );
    let rejected = serde_json::to_value(session_snapshot(&lock_field(&fresh.session))).unwrap();
    assert_eq!(rejected["credentials"]["issue"], "corrupt");
    assert_eq!(rejected["credentials"]["cleanupPending"], true);
    assert!(root.join("jira-restore-blocked").is_file());
    assert!(!rejected.to_string().contains("synthetic-private-token"));

    let store = std::sync::Arc::new(LoggingMemoryStore(Mutex::new(None)));
    let dir = TempDir::new("275-log-workers");
    let root = &dir.0;
    let block_path = root.join("jira-restore-blocked");
    let persistence = std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path,
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    });
    let live = JiraSession::default();
    *lock_field(&live.persistence) = Some(persistence.clone());
    let epoch = {
        let mut cell = lock_field(&live.session);
        cell.epoch += 1;
        cell.epoch
    };
    let (save_channel, saved) = test_status_channel();
    lock_field(&live.session).observer = Some(save_channel);
    install_for_test(
        &live,
        epoch,
        Session::Basic {
            site: "team.atlassian.net".into(),
            email: "private@example.test".into(),
            token: "synthetic-private-token".into(),
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap();
    let installed_status = saved.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed_status["site"], "team.atlassian.net");
    assert_eq!(installed_status["credentials"]["savePending"], true);
    let saved_status = saved.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(saved_status["credentials"]["remembered"], true);

    let restored = JiraSession::default();
    *lock_field(&restored.persistence) = Some(persistence.clone());
    *lock_field(&restored.myself_for_test) = Some(std::sync::Arc::new(|site, email, token| {
        assert_eq!(
            (site, email, token),
            (
                "team.atlassian.net",
                "private@example.test",
                "synthetic-private-token"
            )
        );
        Ok(JiraAccount {
            id: "synthetic-account-id".into(),
            name: "Synthetic User".into(),
        })
    }));
    restore_saved_once(&restored).await;
    let restored_status =
        serde_json::to_value(session_snapshot(&lock_field(&restored.session))).unwrap();
    assert_eq!(restored_status["credentials"]["remembered"], true);
    assert_eq!(restored_status["account"]["id"], "synthetic-account-id");
    assert_eq!(restored_status["account"]["name"], "Synthetic User");
    let (delete_channel, deleted) = test_status_channel();
    disconnect_session(&restored, delete_channel).await.unwrap();
    let deleted_status = deleted.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(deleted_status["credentials"]["cleanupPending"], false);
    assert!(lock_field(&store.0).is_none());

    let server = scripted_http_server(vec![
        (
            "GET /oauth/token/accessible-resources".into(),
            json_response(
                200,
                &json!([{
                    "id": FIRST_CLOUDID,
                    "url": "https://second.atlassian.net",
                    "name": "Second",
                    "scopes": ["read:jira-work"]
                }]),
            ),
        ),
        (
            "POST /relay".into(),
            json_response(
                200,
                &json!({"access_token": "log-access-2", "refresh_token": "log-refresh-2", "expires_in":3600}),
            ),
        ),
        (
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
            json_response(
                200,
                &json!({"accountId": "synthetic-account-id", "displayName": "Synthetic User"}),
            ),
        ),
    ]);
    let oauth_live = JiraSession::default();
    *lock_field(&oauth_live.persistence) = Some(persistence.clone());
    *lock_field(&oauth_live.oauth_origin_for_test) = Some(server.base.clone());
    let (oauth_channel, oauth_saved) = test_status_channel();
    finish_oauth_grant(
        &oauth_live,
        current_oauth_attempt(&oauth_live),
        oauth_channel,
        &http_client().unwrap(),
        &json!({"access_token": "log-access-1", "refresh_token": "log-refresh-1", "expires_in":3600}),
    )
    .await
    .unwrap();
    let oauth_installed_status = oauth_saved.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(oauth_installed_status["method"], "oauth");
    let oauth_saved_status = oauth_saved.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(oauth_saved_status["credentials"]["remembered"], true);

    let oauth_restored = JiraSession::default();
    *lock_field(&oauth_restored.persistence) = Some(persistence);
    *lock_field(&oauth_restored.oauth_origin_for_test) = Some(server.base.clone());
    restore_saved_once(&oauth_restored).await;
    let oauth_restored_status =
        serde_json::to_value(session_snapshot(&lock_field(&oauth_restored.session))).unwrap();
    assert_eq!(oauth_restored_status["connected"], true);
    assert_eq!(oauth_restored_status["method"], "oauth");
    assert_eq!(oauth_restored_status["credentials"]["remembered"], true);
    assert_eq!(
        oauth_restored_status["account"]["id"],
        "synthetic-account-id"
    );
    assert_eq!(oauth_restored_status["account"]["name"], "Synthetic User");
    assert_eq!(
        lock_field(&store.0).as_deref(),
        Some(&br#"{"version":2,"cloudid":"1324a887-8877-4dc0-a8e4-abc123def456","site":"second.atlassian.net","refresh":"log-refresh-2"}"#[..])
    );
    let (oauth_delete_channel, oauth_deleted) = test_status_channel();
    disconnect_session(&oauth_restored, oauth_delete_channel)
        .await
        .unwrap();
    let oauth_deleted_status = oauth_deleted.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(oauth_deleted_status["credentials"]["cleanupPending"], false);
    assert!(lock_field(&store.0).is_none());

    let lines = capture.lines().join("\n");
    let oauth_secrets = [
        "log-refresh-1",
        "log-refresh-2",
        "log-access-1",
        "log-access-2",
        FIRST_CLOUDID,
    ];
    for status in [
        &oauth_installed_status,
        &oauth_saved_status,
        &oauth_restored_status,
        &oauth_deleted_status,
    ] {
        let wire = status.to_string();
        for secret in oauth_secrets {
            assert!(!wire.contains(secret), "a status disclosed {secret}");
        }
    }
    for secret in oauth_secrets {
        assert!(
            !lines.contains(secret),
            "a log line disclosed a synthetic OAuth secret"
        );
    }
    for marker in [
        "credential-worker: save",
        "credential-worker: load",
        "credential-worker: delete",
    ] {
        assert!(
            lines.contains(marker),
            "native worker log marker missing: {marker}"
        );
    }
    for secret in [
        "private@example.test",
        "synthetic-private-token",
        "team.atlassian.net",
    ] {
        assert!(
            !lines.contains(secret),
            "native worker log disclosed a synthetic credential"
        );
    }
    for status in [
        installed_status,
        saved_status,
        restored_status,
        deleted_status,
    ] {
        let wire = status.to_string();
        assert!(!wire.contains("private@example.test"));
        assert!(!wire.contains("synthetic-private-token"));
    }
}

#[test]
fn resolve_site_pins_to_the_connected_tenant() {
    // The connected site is honoured; a different (valid-shaped) tenant is rejected so the
    // Basic credential can't be replayed cross-tenant; no session = not-connected.
    assert!(resolve_site(Some("team.atlassian.net"), "team.atlassian.net").is_ok());
    assert_eq!(
        resolve_site(Some("team.atlassian.net"), "evil.atlassian.net"),
        Err(JiraFailure::SiteMismatch)
    );
    assert_eq!(
        resolve_site(None, "team.atlassian.net"),
        Err(JiraFailure::NotConnected)
    );
}

#[test]
fn resolve_session_credential_never_pairs_with_another_tenant() {
    let state = JiraSession::default();
    for (site, other, email, token, epoch, header, base) in [
        (
            "a.atlassian.net",
            "b.atlassian.net",
            "ea",
            "ta",
            7,
            "Basic ZWE6dGE=",
            "https://a.atlassian.net",
        ),
        (
            "b.atlassian.net",
            "a.atlassian.net",
            "eb",
            "tb",
            8,
            "Basic ZWI6dGI=",
            "https://b.atlassian.net",
        ),
    ] {
        {
            let mut cell = lock_field(&state.session);
            cell.current = Some(Session::Basic {
                site: site.into(),
                email: email.into(),
                token: token.into(),
                account: JiraAccount::default(),
            });
            cell.epoch = epoch;
        }
        let (auth, _, resolved_base, resolved_epoch) = resolve_session(&state, site).unwrap();
        assert!(matches!(auth, RequestAuth::Fixed(value) if value == header));
        assert_eq!(resolved_base, base);
        assert_eq!(resolved_epoch, epoch);
        assert_eq!(
            resolve_session(&state, other).err(),
            Some(JiraFailure::SiteMismatch)
        );
    }
}

// CWE-613: every session commit goes through commit_if_current, which installs the session
// ONLY while the epoch the login began under is still current. A disconnect (or a newer login)
// during the /myself await bumps the epoch, so a stale in-flight commit must abort rather than
// resurrect the just-cleared session. This binds the FIX (a revert of the guard inside
// commit_if_current goes red here), not just a comparator. That the callers hold the session guard
// with no .await between the epoch read and the write is a structural property verified by review.
#[test]
fn commit_if_current_writes_only_when_epoch_unchanged() {
    let session = || Session::OAuth {
        cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".to_string(),
        access: "tok".to_string(),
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
    };
    // A disconnect/newer login bumped the epoch past this login's stamp → superseded, and the cell
    // is left UNTOUCHED (the just-cleared session is NOT resurrected).
    let mut cell = SessionCell {
        current: None,
        epoch: 6,
        ..Default::default()
    };
    assert_eq!(
        commit_if_current(&mut cell, 5, session()).err().as_deref(),
        Some("superseded")
    );
    assert!(cell.current.is_none());
    assert_eq!(
        cell.epoch, 6,
        "a refused commit changes nothing, the epoch included"
    );
    // Epoch still current (no disconnect between begin and commit) → the session is installed,
    // and the install itself advances the epoch: the value the attempt was stamped with
    // spanned "previous credential in force, this one pending", so it must not name the
    // installed credential too.
    let mut cell_ok = SessionCell {
        current: None,
        epoch: 5,
        ..Default::default()
    };
    assert!(commit_if_current(&mut cell_ok, 5, session()).is_ok());
    assert!(cell_ok.current.is_some());
    assert_eq!(
        cell_ok.epoch, 6,
        "an install is an auth event and bumps the epoch"
    );
}

// The latest sign-in attempt wins: an attempt a newer one has overtaken writes nothing, before or
// after the newer one installs, and the newer one installs.
#[test]
fn a_stale_sign_in_attempt_cannot_write_the_session() {
    let state = JiraSession::default();
    let basic = |site: &str, token: &str| Session::Basic {
        site: site.into(),
        email: "a@example.test".into(),
        token: token.into(),
        account: JiraAccount::default(),
    };
    let (older_observer, _older_updates) = test_status_channel();
    let older = begin_credential_attempt(&state, older_observer);
    let (newer_observer, _newer_updates) = test_status_channel();
    let newer = begin_credential_attempt(&state, newer_observer);
    assert_eq!(
        commit_if_current(
            &mut lock_field(&state.session),
            older,
            basic("older.atlassian.net", "synthetic-older")
        )
        .err()
        .as_deref(),
        Some("superseded")
    );
    assert!(
        lock_field(&state.session).current.is_none(),
        "the older attempt wrote nothing"
    );
    assert_eq!(
        lock_field(&state.session).epoch,
        newer,
        "a refused commit changes nothing, the epoch included"
    );
    commit_if_current(
        &mut lock_field(&state.session),
        newer,
        basic("newer.atlassian.net", "synthetic-newer"),
    )
    .expect("the newest attempt installs");
    assert_eq!(
        commit_if_current(
            &mut lock_field(&state.session),
            older,
            basic("older.atlassian.net", "synthetic-older")
        )
        .err()
        .as_deref(),
        Some("superseded")
    );
    let Some(Session::Basic { site, .. }) = lock_field(&state.session).current.clone() else {
        panic!("the newer attempt's Basic session must be installed")
    };
    assert_eq!(site, "newer.atlassian.net");
}

#[test]
fn basic_auth_base64s_the_email_token_pair() {
    let h = basic_auth("me@team.com", "tok123");
    assert!(h.starts_with("Basic "));
    let decoded = STANDARD.decode(h.trim_start_matches("Basic ")).unwrap();
    assert_eq!(String::from_utf8(decoded).unwrap(), "me@team.com:tok123");
}
