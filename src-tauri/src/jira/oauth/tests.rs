use super::*;
use crate::http::http_client_with_timeouts;
use crate::jira::session::{
    disconnect_session, jira_connect, jira_session_status, resolve_site, session_snapshot,
    JiraAccount,
};
use crate::jira::test_support::{
    browser_sign_in_fixture, install_for_test, oauth_sign_in_fixture, test_status_channel,
    MemoryStore, FIRST_CLOUDID, SECOND_CLOUDID,
};
use crate::jira_credentials::{establish_restore_block, CredentialIssue, JiraPersistence};
use crate::test_support::{
    expected_jira_build, isolated_test_owner, scripted_http_server, ThreadLogCapture,
    CUSTOM_JIRA_TEST_SCOPE,
};
use std::sync::Mutex;
use tauri::Manager;

#[tokio::test]
async fn both_oauth_install_paths_retire_saved_basic_credentials() {
    let source = include_str!("../oauth.rs");
    let single_path = source
        .split_once("async fn finish_oauth_grant(")
        .unwrap()
        .1
        .split_once("async fn oauth_myself_account(")
        .unwrap()
        .0;
    let selected_path = source
        .split_once("async fn jira_oauth_select_site_impl(")
        .unwrap()
        .1
        .split_once("\n}\n")
        .unwrap()
        .0;
    let after_grant = single_path
        .find("parse_accessible_resources(&resources)?")
        .unwrap();
    let attempt = single_path
        .find("begin_credential_attempt(state, on_status)")
        .unwrap();
    let choose_site = single_path.find("if candidates.len() > 1").unwrap();
    assert!(
        after_grant < attempt && attempt < choose_site,
        "OAuth retires pending restore only after a validated grant and before site choice"
    );
    let manual_path = include_str!("../session.rs")
        .split_once("async fn jira_connect_impl(")
        .unwrap()
        .1
        .split_once("\n}\n")
        .unwrap()
        .0;
    assert!(
        manual_path.contains("begin_credential_attempt(&state, on_status)"),
        "manual sign-in shares the credential attempt transition"
    );
    assert!(
        single_path.contains("install_oauth("),
        "single-site OAuth must use the shared cleanup path"
    );
    assert!(
        selected_path.contains("install_oauth("),
        "selected-site OAuth must use the shared cleanup path"
    );
    for (label, old_site, old_email, old_token) in [
        (
            "single",
            "first.atlassian.net",
            "a@example.test",
            "synthetic-a",
        ),
        (
            "selected",
            "second.atlassian.net",
            "b@example.test",
            "synthetic-b",
        ),
    ] {
        let saved =
            jira_credentials::encode_record(old_site.into(), old_email.into(), old_token.into())
                .unwrap();
        let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
        let root = std::env::temp_dir().join(format!(
            "flowgauge-275-oauth-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&root).unwrap();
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
        let mine = {
            let mut cell = lock_field(&state.session);
            cell.epoch += 1;
            cell.epoch
        };
        let (observer, terminal) = test_status_channel();
        lock_field(&state.session).observer = Some(observer);
        let credentials = install_for_test(
            &state,
            mine,
            Session::OAuth {
                cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".into(),
                access: format!("synthetic-oauth-{label}"),
                site_url: old_site.into(),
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
        assert!(credentials.cleanup_pending);
        let installed = terminal.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(installed["connected"], true);
        assert_eq!(installed["method"], "oauth");
        assert_eq!(installed["credentials"]["cleanupPending"], true);
        let result = terminal
            .recv_timeout(Duration::from_secs(5))
            .expect("Basic cleanup after OAuth install");
        assert_eq!(result["credentials"]["cleanupPending"], false);
        assert_eq!(result["method"], "oauth");
        assert!(
            lock_field(&store.0).is_none(),
            "saved Basic token must be retired"
        );
        assert!(!block.exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn single_site_oauth_sign_in_saves_its_refresh_token() {
    let state = JiraSession::default();
    let (store, root, server) = oauth_sign_in_fixture(
        &state,
        "single",
        &[(FIRST_CLOUDID, "second.atlassian.net", "Second")],
        FIRST_CLOUDID,
    );
    let (observer, updates) = test_status_channel();
    let result = finish_oauth_grant(
        &state,
        current_oauth_attempt(&state),
        observer,
        &http_client().unwrap(),
        &json!({"access_token": "synthetic-access", "refresh_token": "synthetic-refresh", "expires_in":3600}),
    )
    .await
    .unwrap();
    let OAuthBeginResult::Connected { display_name } = result else {
        panic!("a single-site grant connects outright");
    };
    assert_eq!(display_name, "Synthetic User");
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["method"], "oauth");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(installed["credentials"]["cleanupPending"], false);
    assert_eq!(installed["account"]["id"], "synthetic-account-id");
    assert_eq!(installed["account"]["name"], "Synthetic User");
    let terminal = updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the refresh token save completes");
    assert_eq!(terminal["account"]["id"], "synthetic-account-id");
    assert_eq!(terminal["account"]["name"], "Synthetic User");
    assert_eq!(terminal["method"], "oauth");
    assert_eq!(terminal["credentials"]["remembered"], true);
    assert_eq!(terminal["credentials"]["savePending"], false);
    assert_eq!(terminal["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(
        lock_field(&store.0).as_deref(),
        Some(&br#"{"version":2,"cloudid":"1324a887-8877-4dc0-a8e4-abc123def456","site":"second.atlassian.net","refresh":"synthetic-refresh"}"#[..]),
        "the saved manual record is replaced by the OAuth record"
    );
    assert!(!root.join("jira-restore-blocked").exists());
    assert_eq!(
        server.request_lines(),
        vec![
            "GET /oauth/token/accessible-resources".to_string(),
            format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
        ]
    );
    for status in [&installed, &terminal] {
        let wire = status.to_string();
        for secret in ["synthetic-access", "synthetic-refresh", FIRST_CLOUDID] {
            assert!(!wire.contains(secret), "a status must not carry {secret}");
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_site_oauth_sign_in_saves_its_refresh_token() {
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    let (store, root, server) = oauth_sign_in_fixture(
        &state,
        "selected",
        &[
            (FIRST_CLOUDID, "first.atlassian.net", "First"),
            (SECOND_CLOUDID, "second.atlassian.net", "Second"),
        ],
        SECOND_CLOUDID,
    );
    let manual = lock_field(&store.0).clone();
    let (grant_observer, grant_updates) = test_status_channel();
    let result = finish_oauth_grant(
        &state,
        current_oauth_attempt(&state),
        grant_observer,
        &http_client().unwrap(),
        &json!({"access_token": "synthetic-access", "refresh_token": "synthetic-refresh", "expires_in":3600}),
    )
    .await
    .unwrap();
    let OAuthBeginResult::ChooseSite { sites } = result else {
        panic!("a two-site grant asks which site to pin");
    };
    assert_eq!(
        sites
            .iter()
            .map(|site| (site.name.as_str(), site.host.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("First", "first.atlassian.net"),
            ("Second", "second.atlassian.net")
        ]
    );
    assert!(grant_updates.try_recv().is_err());
    assert_eq!(
        *lock_field(&store.0),
        manual,
        "nothing is stored before a site is pinned"
    );
    let (observer, updates) = test_status_channel();
    let connected = jira_oauth_select_site_impl(app.state(), 1, observer)
        .await
        .unwrap();
    assert_eq!(connected.display_name, "Synthetic User");
    assert!(connected.credentials.save_pending);
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["site"], "second.atlassian.net");
    assert_eq!(installed["method"], "oauth");
    assert_eq!(installed["credentials"]["savePending"], true);
    assert_eq!(installed["account"]["id"], "synthetic-account-id");
    assert_eq!(installed["account"]["name"], "Synthetic User");
    let terminal = updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the refresh token save completes");
    assert_eq!(terminal["account"]["id"], "synthetic-account-id");
    assert_eq!(terminal["account"]["name"], "Synthetic User");
    assert_eq!(terminal["credentials"]["remembered"], true);
    assert_eq!(terminal["credentials"]["issue"], serde_json::Value::Null);
    assert_eq!(
        lock_field(&store.0).as_deref(),
        Some(&br#"{"version":2,"cloudid":"2324a887-8877-4dc0-a8e4-abc123def456","site":"second.atlassian.net","refresh":"synthetic-refresh"}"#[..]),
        "the record carries the site the user picked"
    );
    assert!(lock_field(&state.pending_oauth).is_none());
    assert_eq!(
        server.request_lines(),
        vec![
            "GET /oauth/token/accessible-resources".to_string(),
            format!("GET /ex/jira/{SECOND_CLOUDID}/rest/api/3/myself"),
        ]
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn oauth_sign_in_without_a_refresh_token_works_for_this_run_and_reports_not_issued() {
    let state = JiraSession::default();
    let (store, root, server) = oauth_sign_in_fixture(
        &state,
        "not-issued",
        &[(FIRST_CLOUDID, "second.atlassian.net", "Second")],
        FIRST_CLOUDID,
    );
    let client = http_client().unwrap();
    let (observer, updates) = test_status_channel();
    let result = finish_oauth_grant(
        &state,
        current_oauth_attempt(&state),
        observer,
        &client,
        &json!({"access_token": "synthetic-access", "expires_in":3600}),
    )
    .await
    .unwrap();
    assert!(matches!(result, OAuthBeginResult::Connected { .. }));
    let installed = updates.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(installed["connected"], true);
    assert_eq!(installed["credentials"]["cleanupPending"], true);
    assert_eq!(installed["credentials"]["issue"], serde_json::Value::Null);
    let terminal = updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the saved sign-in is retired");
    assert_eq!(terminal["connected"], true);
    assert_eq!(terminal["method"], "oauth");
    assert_eq!(terminal["credentials"]["remembered"], false);
    assert_eq!(terminal["credentials"]["cleanupPending"], false);
    assert_eq!(terminal["credentials"]["issue"], "not-issued");
    assert!(
        lock_field(&store.0).is_none(),
        "the saved manual record is retired"
    );

    let epoch = lock_field(&state.session).epoch;
    let requests = server.request_lines().len();
    let (refused_observer, refused_updates) = test_status_channel();
    let refused = finish_oauth_grant(
        &state,
        current_oauth_attempt(&state),
        refused_observer,
        &client,
        &json!({}),
    )
    .await;
    assert_eq!(refused.err(), Some(JiraFailure::NoAccessToken));
    assert_eq!(lock_field(&state.session).epoch, epoch);
    assert_eq!(server.request_lines().len(), requests);
    assert!(refused_updates.try_recv().is_err());
    assert!(updates.try_recv().is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn post_grant_oauth_attempt_retires_pending_restore() {
    let app = tauri::test::mock_app();
    assert!(app.manage(JiraSession::default()));
    let state = app.state::<JiraSession>();
    {
        let mut cell = lock_field(&state.session);
        cell.restore_attempted = true;
        cell.credentials.restore_pending = true;
    }
    let (observer, updates) = test_status_channel();
    let grant = parse_accessible_resources(&serde_json::json!([
        {"id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://first.atlassian.net", "name": "First", "scopes": ["read:jira-work"]},
        {"id": "2324a887-8877-4dc0-a8e4-abc123def456", "url": "https://second.atlassian.net", "name": "Second", "scopes": ["read:jira-work"]}
    ])).unwrap();
    let mine = begin_credential_attempt(&state, observer);
    *lock_field(&state.pending_oauth) = Some(PendingOAuth {
        tokens: OAuthTokens {
            access: "synthetic-grant".into(),
            refresh: None,
            expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
            renew_at: tokio::time::Instant::now() + Duration::from_secs(3540),
        },
        candidates: grant,
        epoch: mine,
    });
    let abandoned = jira_session_status(app.state(), test_status_channel().0)
        .await
        .unwrap();
    assert!(!abandoned.connected);
    assert!(!abandoned.credentials.restore_pending);
    assert!(matches!(
        abandoned.credentials.issue,
        Some(CredentialIssue::Interrupted)
    ));
    assert!(updates.try_recv().is_err());
    let (selection_observer, selection_updates) = test_status_channel();
    let invalid = jira_oauth_select_site_impl(app.state(), 2, selection_observer).await;
    assert_eq!(invalid.err(), Some(JiraFailure::InvalidSiteIndex));
    let after_invalid = jira_session_status(app.state(), test_status_channel().0)
        .await
        .unwrap();
    assert!(!after_invalid.credentials.restore_pending);
    assert!(matches!(
        after_invalid.credentials.issue,
        Some(CredentialIssue::Interrupted)
    ));
    assert!(selection_updates.try_recv().is_err());
    let (failed_observer, failed_updates) = test_status_channel();
    let later = begin_credential_attempt(&state, failed_observer);
    assert_eq!(
        install_for_test(
            &state,
            later,
            Session::OAuth {
                cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".into(),
                access: "synthetic-grant".into(),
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
        .err(),
        Some(JiraFailure::StorageUnconfigured)
    );
    let failed = jira_session_status(app.state(), test_status_channel().0)
        .await
        .unwrap();
    assert!(!failed.credentials.restore_pending);
    assert!(lock_field(&state.session).current.is_none());
    assert!(failed_updates.try_recv().is_err());
}

#[tokio::test]
async fn pre_grant_oauth_cancellation_keeps_pending_restore() {
    let state = JiraSession::default();
    let (observer, updates) = test_status_channel();
    {
        let mut cell = lock_field(&state.session);
        cell.restore_attempted = true;
        cell.credentials.restore_pending = true;
        cell.observer = Some(observer);
    }
    let before = lock_field(&state.session).epoch;
    request_oauth_cancel(&state);
    let after = session_snapshot(&lock_field(&state.session));
    assert_eq!(lock_field(&state.session).epoch, before);
    assert!(after.credentials.restore_pending);
    assert!(updates.try_recv().is_err());
}

#[test]
fn oauth_base_builds_the_ex_jira_cloudid_url() {
    assert_eq!(
        oauth_base("1324a887-8877-4dc0-a8e4-abc123def456"),
        "https://api.atlassian.com/ex/jira/1324a887-8877-4dc0-a8e4-abc123def456"
    );
}

#[test]
fn oauth_session_resolves_to_cloudid_base_and_bearer_pinned_to_host() {
    // Constructs the OAuth variant so it isn't dead under `cargo test`; the seam test above
    // already drives resolve_session's seam directly (State has no test constructor), so this
    // mirrors resolve_session's OAuth arm by hand against independently-specified values.
    let session = Session::OAuth {
        cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".to_string(),
        access: "AT-xyz".to_string(),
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
    let (cloudid, access, site_url) = match session {
        Session::OAuth {
            cloudid,
            access,
            site_url,
            ..
        } => (cloudid, access, site_url),
        Session::Basic { .. } => unreachable!("this test only ever stores an OAuth session"),
    };
    assert_eq!(
        oauth_base(&cloudid),
        "https://api.atlassian.com/ex/jira/1324a887-8877-4dc0-a8e4-abc123def456"
    );
    assert_eq!(format!("Bearer {access}"), "Bearer AT-xyz");
    assert!(resolve_site(Some(&site_url), "team.atlassian.net").is_ok());
    assert_eq!(
        resolve_site(Some(&site_url), "evil.atlassian.net"),
        Err(JiraFailure::SiteMismatch)
    );
}

#[test]
fn build_authorize_url_carries_public_params_and_no_secret() {
    let url_str =
        build_authorize_url("cid-123", "http://127.0.0.1:51234/callback", "st-abc").unwrap();
    let url = reqwest::Url::parse(&url_str).unwrap();
    assert_eq!(url.host_str(), Some("auth.atlassian.com"));
    assert_eq!(url.path(), "/authorize");
    let params: std::collections::HashMap<String, String> =
        url.query_pairs().into_owned().collect();
    assert_eq!(
        params.get("response_type").map(String::as_str),
        Some("code")
    );
    assert_eq!(params.get("prompt").map(String::as_str), Some("consent"));
    assert_eq!(
        params.get("audience").map(String::as_str),
        Some("api.atlassian.com")
    );
    assert_eq!(params.get("client_id").map(String::as_str), Some("cid-123"));
    assert_eq!(params.get("state").map(String::as_str), Some("st-abc"));
    assert_eq!(
        params.get("redirect_uri").map(String::as_str),
        Some("http://127.0.0.1:51234/callback")
    );
    // /myself's displayName 401s under read:jira-work alone, so read:jira-user is required
    // (docs/SPEC-jira-data-capture.md §10 (c)); Atlassian issues the refresh token a saved
    // sign-in needs only when offline_access is requested.
    assert_eq!(
        params.get("scope").map(String::as_str),
        Some("read:jira-work read:jira-user offline_access")
    );
    // NEVER carries the client_secret — only the public client_id.
    assert!(!url_str.contains("client_secret"));
    assert!(!url_str.contains("secret"));
}

#[tokio::test]
async fn jira_oauth_uses_the_build_pair() {
    let expected = expected_jira_build();
    let state = JiraSession::default();
    let mut consent = None;
    let result = sign_in_through_browser(
        &state,
        test_status_channel().0,
        || std::net::TcpListener::bind("127.0.0.1:0"),
        |url| {
            consent = Some(reqwest::Url::parse(url).expect("parse the Jira consent URL"));
            false
        },
    )
    .await;

    assert_eq!(sign_in_outcome(result), Err(JiraFailure::BrowserOpenFailed));
    let consent = consent.expect("the opener received the consent URL");
    assert_eq!(consent.host_str(), Some("auth.atlassian.com"));
    let params: std::collections::HashMap<_, _> = consent.query_pairs().into_owned().collect();
    assert_eq!(
        params.get("redirect_uri").map(String::as_str),
        Some("http://127.0.0.1:8117/callback")
    );
    let relay = oauth_relay_url(&state);
    assert_eq!(
        (params.get("client_id").map(String::as_str), relay.as_str()),
        (
            Some(expected.client_id.as_str()),
            expected.relay_url.as_str()
        )
    );
}

#[test]
fn jira_restore_block_is_scoped_to_the_build_pair() {
    let root = crate::test_support::TempDir::new("jira-restore-block");
    let block_name = "jira-restore-blocked";
    let scope = expected_jira_build().credential_scope;
    let (expected_name, rival_name) = if scope.is_empty() {
        (
            block_name.into(),
            format!("{block_name}.{CUSTOM_JIRA_TEST_SCOPE}"),
        )
    } else {
        (format!("{block_name}.{scope}"), block_name.into())
    };
    let state = JiraSession::default();
    state.configure_persistence(isolated_test_owner(), root.0.join(block_name));

    let persistence = lock_field(&state.persistence);
    let persistence = persistence.as_ref().expect("configured persistence");
    let expected_path = root.0.join(expected_name);
    assert_eq!(persistence.block_path.parent(), Some(root.0.as_path()));
    assert_eq!(persistence.block_path, expected_path);
    drop(establish_restore_block(&root.0.join(rival_name)).expect("establish a rival build block"));
    assert!(!persistence.blocked().expect("read restore block"));
    drop(establish_restore_block(&expected_path).expect("establish this build's block"));
    assert!(persistence.blocked().expect("read restore block"));
}

#[test]
fn state_matches_rejects_empty_and_mismatch() {
    assert!(state_matches("abc", "abc"));
    assert!(!state_matches("abc", "xyz"));
    assert!(!state_matches("", ""));
    assert!(!state_matches("", "abc"));
    assert!(!state_matches("abc", ""));
}

// Only Atlassian's redirect for THIS attempt yields a code: every local probe (a port scanner's
// `GET /`, a TLS ClientHello, `/favicon.ico`), a non-GET, and any /callback without our state or without
// a code is Ignore, so it can neither end the sign-in nor supply its code.
#[test]
fn classify_loopback_request_returns_the_code_only_for_a_get_callback_with_our_state() {
    assert_eq!(
        classify_loopback_request("GET /callback?code=the-code&state=ours HTTP/1.1", "ours"),
        LoopbackRequest::Callback {
            code: "the-code".to_string()
        }
    );
    let tls_hello = String::from_utf8_lossy(&[0x16, 0x03, 0x01, 0x00, 0xf1, 0x01]).into_owned();
    for line in [
        "GET /callback?code=the-code&state=theirs HTTP/1.1",
        "GET /callback?code=the-code HTTP/1.1",
        "GET / HTTP/1.1",
        "GET /favicon.ico HTTP/1.1",
        tls_hello.as_str(),
        "POST /callback?code=the-code&state=ours HTTP/1.1",
        "GET /callback?state=ours HTTP/1.1",
        "GET /other?code=the-code&state=ours HTTP/1.1",
        "GET /callback?code=&state=ours HTTP/1.1",
    ] {
        assert_eq!(
            classify_loopback_request(line, "ours"),
            LoopbackRequest::Ignore,
            "line: {line:?}"
        );
    }
}

// Atlassian's error redirect (RFC 6749 s4.1.2.1) ends the sign-in only under our state, classified by
// the `error` value alone: access_denied is the user's Cancel (or no grantable site), anything else a
// failed request. An error beats a code riding alongside it.
#[test]
fn classify_loopback_request_maps_atlassians_error_redirect_by_error_value_under_our_state() {
    let cases = [
        (
            "GET /callback?error=access_denied&error_description=User+did+not+authorize+the+request&state=ours HTTP/1.1",
            LoopbackRequest::Denied,
        ),
        (
            "GET /callback?error=server_error&state=ours HTTP/1.1",
            LoopbackRequest::Failed,
        ),
        (
            "GET /callback?error=invalid_scope&state=ours HTTP/1.1",
            LoopbackRequest::Failed,
        ),
        (
            "GET /callback?error=access_denied&state=theirs HTTP/1.1",
            LoopbackRequest::Ignore,
        ),
        (
            "GET /callback?error=access_denied HTTP/1.1",
            LoopbackRequest::Ignore,
        ),
        (
            "GET /callback?code=x&error=access_denied&state=ours HTTP/1.1",
            LoopbackRequest::Denied,
        ),
    ];
    for (line, expected) in cases {
        assert_eq!(
            classify_loopback_request(line, "ours"),
            expected,
            "line: {line}"
        );
    }
}

#[test]
fn relay_grant_body_shapes_the_swap_without_a_secret() {
    let body = relay_grant_body("c", "http://127.0.0.1:9/callback");
    assert_eq!(body["grant_type"], "authorization_code");
    assert_eq!(body["code"], "c");
    assert_eq!(body["redirect_uri"], "http://127.0.0.1:9/callback");
    assert!(body.get("client_id").is_none());
    assert!(body.get("client_secret").is_none());
}

#[tokio::test]
async fn oauth_code_exchange_refuses_relay_redirect() {
    use std::io::Write;

    let destination = scripted_http_server(vec![]);
    let relay = scripted_http_server(vec![(
        "POST /relay".into(),
        format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {}/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            destination.base
        ),
    )]);
    let state = JiraSession::default();
    *lock_field(&state.oauth_origin_for_test) = Some(relay.base.clone());
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut callback = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let result = sign_in_through_browser(
        &state,
        test_status_channel().0,
        move || Ok(listener),
        |url| {
            let consent = reqwest::Url::parse(url).unwrap();
            let csrf_state = consent
                .query_pairs()
                .find(|(key, _)| key == "state")
                .unwrap()
                .1;
            callback
                .write_all(
                    format!(
                        "GET /callback?code=synthetic-code&state={csrf_state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .unwrap();
            true
        },
    )
    .await;

    assert_eq!(sign_in_outcome(result), Err(JiraFailure::TokenSwapFailed));
    assert_eq!(relay.request_lines(), ["POST /relay"]);
    let requests = relay.raw_requests();
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].split_once("\r\n\r\n").unwrap().1).unwrap(),
        json!({
            "grant_type": "authorization_code",
            "code": "synthetic-code",
            "redirect_uri": "http://127.0.0.1:8117/callback"
        }),
    );
    assert!(destination.request_lines().is_empty());
}

#[tokio::test]
async fn live_token_swap_uses_fixed_provenance_for_rate_limit_failure() {
    let response = concat!(
        "HTTP/1.1 429 Too Many Requests\r\n",
        "X-Flowgauge-Rate-Limit-Source: relay\r\n",
        "Content-Type: application/json\r\n",
        "Content-Length: 2\r\n",
        "Connection: close\r\n",
        "\r\n",
        "{}"
    );
    let server = scripted_http_server(vec![("POST /test".to_string(), response.to_string())]);
    let relay_url = format!("{}/test", server.base);
    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();

    let result = swap_oauth_token(&client, &relay_url, &json!({ "grant_type": "test-only" })).await;

    assert_eq!(
        result,
        Err(JiraFailure::TokenSwapRateLimitedRelay),
        "the live HTTP response path must classify 429s from the fixed provenance header"
    );
}

#[test]
fn token_swap_429_classification_is_source_specific_and_body_free() {
    const SOURCE_HEADER: &str = "x-flowgauge-rate-limit-source";
    const HOSTILE_HEADER: &str = "RAW-provenance-header";
    const HOSTILE_BODY: &str = "BODY-private-oauth-response";
    const HOSTILE_CODE: &str = "AUTHORIZATION-CODE-private";
    const HOSTILE_TOKEN: &str = "ATATT-super-secret-token";
    const HOSTILE_CLIENT_ID: &str = "CLIENT-ID-private";
    const HOSTILE_CLIENT_SECRET: &str = "CLIENT-SECRET-private";
    fn headers(values: &[&str]) -> reqwest::header::HeaderMap {
        let mut headers = reqwest::header::HeaderMap::new();
        for value in values {
            headers.append(
                reqwest::header::HeaderName::from_static(SOURCE_HEADER),
                reqwest::header::HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    let relay = token_swap_failure(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers(&["relay"]));
    let atlassian = token_swap_failure(
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        &headers(&["atlassian"]),
    );
    let unknown_absent = token_swap_failure(
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        &reqwest::header::HeaderMap::new(),
    );
    let ordinary_failure =
        token_swap_failure(reqwest::StatusCode::BAD_REQUEST, &headers(&["relay"]));
    assert_eq!(relay, JiraFailure::TokenSwapRateLimitedRelay);
    assert_eq!(atlassian, JiraFailure::TokenSwapRateLimitedAtlassian);
    assert_eq!(unknown_absent, JiraFailure::TokenSwapRateLimitedUnknown);
    assert_eq!(ordinary_failure, JiraFailure::TokenSwapFailed);

    assert_eq!(
        token_swap_failure(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            &headers(&["relay", "relay"]),
        ),
        JiraFailure::TokenSwapRateLimitedRelay,
        "repeated identical provenance stays source-specific",
    );
    for hostile in [
        headers(&["relay", "atlassian"]),
        headers(&["anything-else"]),
        // The classifier has no body/code/token/client parameter. Replaying those sentinels as
        // arbitrary header text proves even its only untrusted input can never be echoed.
        headers(&[
            HOSTILE_HEADER,
            HOSTILE_BODY,
            HOSTILE_CODE,
            HOSTILE_TOKEN,
            HOSTILE_CLIENT_ID,
            HOSTILE_CLIENT_SECRET,
        ]),
        headers(&[" relay "]),
    ] {
        assert_eq!(
            token_swap_failure(reqwest::StatusCode::TOO_MANY_REQUESTS, &hostile),
            JiraFailure::TokenSwapRateLimitedUnknown,
        );
    }
    let mut malformed = reqwest::header::HeaderMap::new();
    malformed.append(
        reqwest::header::HeaderName::from_static(SOURCE_HEADER),
        reqwest::header::HeaderValue::from_bytes(&[0xff]).unwrap(),
    );
    assert_eq!(
        token_swap_failure(reqwest::StatusCode::TOO_MANY_REQUESTS, &malformed),
        JiraFailure::TokenSwapRateLimitedUnknown,
    );

    let fixed_codes = [
        relay,
        atlassian,
        unknown_absent,
        ordinary_failure,
        token_swap_failure(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            &headers(&[
                HOSTILE_HEADER,
                HOSTILE_BODY,
                HOSTILE_CODE,
                HOSTILE_TOKEN,
                HOSTILE_CLIENT_ID,
                HOSTILE_CLIENT_SECRET,
            ]),
        ),
    ];
    for error in fixed_codes {
        assert!(
            [
                JiraFailure::TokenSwapRateLimitedRelay,
                JiraFailure::TokenSwapRateLimitedAtlassian,
                JiraFailure::TokenSwapRateLimitedUnknown,
                JiraFailure::TokenSwapFailed,
            ]
            .contains(&error),
            "classifier must return only an allowlisted fixed code: {error}",
        );
        let text = error.to_string();
        for sentinel in [
            HOSTILE_HEADER,
            HOSTILE_BODY,
            HOSTILE_CODE,
            HOSTILE_TOKEN,
            HOSTILE_CLIENT_ID,
            HOSTILE_CLIENT_SECRET,
        ] {
            assert!(!text.contains(sentinel));
        }
    }
}

#[test]
fn generate_oauth_state_is_nonempty_unique_and_url_safe() {
    let a = generate_oauth_state().unwrap();
    let b = generate_oauth_state().unwrap();
    assert!(!a.is_empty());
    assert!(
        a.len() >= 40,
        "32 random bytes as url-safe base64 ≈ 43 chars"
    );
    assert_ne!(a, b, "state must be unique per call (CSRF unguessability)");
    // URL-safe alphabet only (no +, /, =), so it needs no percent-encoding in the authorize URL.
    assert!(
        a.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
        "state: {a}"
    );
}

#[test]
fn request_target_from_line_extracts_path_and_query() {
    assert_eq!(
        request_target_from_line("GET /callback?code=x&state=y HTTP/1.1").as_deref(),
        Some("/callback?code=x&state=y")
    );
    assert_eq!(
        request_target_from_line("GET / HTTP/1.1").as_deref(),
        Some("/")
    );
    // Malformed request lines → None (never a panic, never a wrong target).
    assert_eq!(request_target_from_line(""), None);
    assert_eq!(request_target_from_line("GET"), None);
    assert_eq!(request_target_from_line("GET /callback"), None); // missing the HTTP-version token
    assert_eq!(request_target_from_line("POST /callback HTTP/1.1"), None); // only a GET is a redirect
    assert_eq!(
        request_target_from_line("GET /callback?code=x&state=y GARBAGE"),
        None
    ); // the third token must be an HTTP-version
    assert_eq!(
        request_target_from_line("GET /callback?code=x&state=y HTTP/1.1 extra"),
        None
    ); // exactly three tokens
}

#[test]
fn parse_accessible_resources_keeps_every_valid_jira_site_validated_and_deduped() {
    // Two distinct valid Jira sites → two candidates, each carrying its OWN cloudid + host + name.
    // Expected values are hand-written from the input above, never a snapshot of the fn's output.
    let two = json!([
        { "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://alpha.atlassian.net", "name": "Alpha", "scopes": ["read:jira-work"] },
        { "id": "2324a887-8877-4dc0-a8e4-abc123def456", "url": "https://beta.atlassian.net/", "name": "Beta", "scopes": ["read:jira-user", "read:jira-work"] }
    ]);
    let got = parse_accessible_resources(&two).unwrap();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].cloudid, "1324a887-8877-4dc0-a8e4-abc123def456");
    assert_eq!(got[0].site_url, "alpha.atlassian.net");
    assert_eq!(got[0].name, "Alpha");
    assert_eq!(got[1].cloudid, "2324a887-8877-4dc0-a8e4-abc123def456");
    assert_eq!(got[1].site_url, "beta.atlassian.net"); // trailing slash on the url stripped
    assert_eq!(got[1].name, "Beta");

    // A single valid site → exactly one candidate (the begin single-site fast path).
    let one = json!([{ "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://solo.atlassian.net", "name": "Solo", "scopes": ["read:jira-work"] }]);
    let got1 = parse_accessible_resources(&one).unwrap();
    assert_eq!(got1.len(), 1);
    assert_eq!(got1[0].cloudid, "1324a887-8877-4dc0-a8e4-abc123def456");
    assert_eq!(got1[0].site_url, "solo.atlassian.net");

    // Valid + invalid mix: a path-injection cloudid and a spoofed host are dropped, the valid kept.
    let mixed = json!([
        { "id": "../../etc", "url": "https://team.atlassian.net", "name": "Bad cloudid", "scopes": ["read:jira-work"] },
        { "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://evil.com", "name": "Spoofed host", "scopes": ["read:jira-work"] },
        { "id": "3324a887-8877-4dc0-a8e4-abc123def456", "url": "https://good.atlassian.net", "name": "Good", "scopes": ["read:jira-work"] }
    ]);
    let got_mixed = parse_accessible_resources(&mixed).unwrap();
    assert_eq!(got_mixed.len(), 1);
    assert_eq!(got_mixed[0].cloudid, "3324a887-8877-4dc0-a8e4-abc123def456");
    assert_eq!(got_mixed[0].site_url, "good.atlassian.net");

    // Duplicate cloudid across two containers → deduped to the FIRST occurrence only.
    let dup = json!([
        { "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://first.atlassian.net", "name": "First", "scopes": ["read:jira-work"] },
        { "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://second.atlassian.net", "name": "Second", "scopes": ["read:jira-work"] }
    ]);
    let got_dup = parse_accessible_resources(&dup).unwrap();
    assert_eq!(got_dup.len(), 1);
    assert_eq!(got_dup[0].site_url, "first.atlassian.net"); // first occurrence wins

    // A Confluence-only container (scopes carry NO Jira scope) is dropped — it would 401 every Jira
    // call, so it must never show as a pick. Here it's the ONLY site → no-accessible-sites.
    let confluence_only = json!([{ "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://wiki.atlassian.net", "name": "Wiki", "scopes": ["read:confluence-content.all"] }]);
    assert_eq!(
        parse_accessible_resources(&confluence_only).err(),
        Some(JiraFailure::NoAccessibleSites)
    );
    // A no-Jira-scope container mixed with a real Jira site → only the Jira site survives.
    let mixed_scope = json!([
        { "id": "1324a887-8877-4dc0-a8e4-abc123def456", "url": "https://wiki.atlassian.net", "name": "Wiki", "scopes": ["read:confluence-content.all"] },
        { "id": "2324a887-8877-4dc0-a8e4-abc123def456", "url": "https://work.atlassian.net", "name": "Work", "scopes": ["read:jira-work"] }
    ]);
    let got_scope = parse_accessible_resources(&mixed_scope).unwrap();
    assert_eq!(got_scope.len(), 1);
    assert_eq!(got_scope[0].site_url, "work.atlassian.net");

    // Empty input and all-invalid input both → the same no-accessible-sites error.
    assert_eq!(
        parse_accessible_resources(&json!([])).err(),
        Some(JiraFailure::NoAccessibleSites)
    );
    let all_bad = json!([{ "id": "../../etc", "url": "https://evil.com", "name": "Nope", "scopes": ["read:jira-work"] }]);
    assert_eq!(
        parse_accessible_resources(&all_bad).err(),
        Some(JiraFailure::NoAccessibleSites)
    );
}

#[test]
fn select_candidate_pins_by_index_and_rejects_out_of_range() {
    // The load-bearing security seam: the webview sends only an ARRAY INDEX and Rust reads the
    // cloudid to pin from its OWN pre-validated array by position, so a cross-tenant mis-pin is
    // structurally impossible. The pin must FOLLOW the index — never a fixed slot.
    let candidates = vec![
        SiteCandidate {
            cloudid: "1324a887-8877-4dc0-a8e4-abc123def456".to_string(),
            site_url: "alpha.atlassian.net".to_string(),
            name: "Alpha".to_string(),
        },
        SiteCandidate {
            cloudid: "2324a887-8877-4dc0-a8e4-abc123def456".to_string(),
            site_url: "beta.atlassian.net".to_string(),
            name: "Beta".to_string(),
        },
    ];
    // Index 0 → candidate 0's cloudid; index 1 → candidate 1's. A mutation that ignored `index`
    // (e.g. always returned candidates[0]) would fail the index-1 assertion.
    assert_eq!(
        select_candidate(&candidates, 0).unwrap().cloudid,
        "1324a887-8877-4dc0-a8e4-abc123def456"
    );
    assert_eq!(
        select_candidate(&candidates, 1).unwrap().cloudid,
        "2324a887-8877-4dc0-a8e4-abc123def456"
    );
    // Out-of-range index errors — it NEVER silently falls back to candidate 0.
    assert_eq!(
        select_candidate(&candidates, 2).err(),
        Some(JiraFailure::InvalidSiteIndex)
    );
}

// SECURITY (availability): a local process that connects to the loopback port but sends nothing must not
// wedge the callback listen forever. Accepted sockets are BLOCKING (O_NONBLOCK isn't inherited across
// accept), so without the per-connection read timeout stream.read() would hang and — since we serve one
// connection — starve the real Atlassian callback (a local login DoS). Race the (blocking) listen against
// an OUTER guard so an unbounded-read regression FAILS via the outer timeout rather than hanging the suite.
#[tokio::test]
async fn listen_for_callback_bounds_the_read_so_a_silent_connection_cant_hang_it() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let _silent = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap(); // connects, sends nothing
    let deadline = Instant::now() + Duration::from_millis(600);
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            listen_for_callback(listener, deadline, &AtomicBool::new(false), "the-state")
        }),
    )
    .await;
    // The OUTER 10s guard did NOT fire — listen_for_callback returned on its own bounded budget...
    assert!(
        res.is_ok(),
        "listen_for_callback hung past the outer guard on a silent connection"
    );
    // ...reporting a timeout, never mis-reading the silent connection as a valid callback.
    assert_eq!(res.unwrap().unwrap(), Err(JiraFailure::CallbackTimeout));
}

// The HAPPY path: a real redirect (browser sends the GET callback line) is read back and its code
// returned. Exercises accept → read → classify → the 200 response write, without a browser. Goes RED if
// the return is broken (e.g. it kept looping) or the classification regresses.
#[tokio::test]
async fn listen_for_callback_reads_a_real_callback_and_returns_its_code() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    // A client that sends the callback request line the browser's redirect would, then reads the reply.
    let client = tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(
            b"GET /callback?code=the-code&state=the-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .unwrap();
        // The listener sends `Connection: close`, so read the whole response to EOF.
        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        resp
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let got = tokio::task::spawn_blocking(move || {
        listen_for_callback(listener, deadline, &AtomicBool::new(false), "the-state")
    })
    .await
    .unwrap();
    let resp = client.await.unwrap();
    assert_eq!(got, Ok("the-code".to_string()));
    assert!(
        resp.starts_with("HTTP/1.1 200 OK\r\n"),
        "the browser should receive a 200 page, got: {resp}"
    );
    // The app can still end the sign-in as cancelled or a token-exchange failure after
    // this page is sent, so it acknowledges receipt and never claims the connection succeeded.
    assert!(resp.contains("received your sign-in"), "got: {resp}");
    assert!(resp.contains("Return to the app"), "got: {resp}");
    assert!(!resp.contains("connected."), "got: {resp}");
    assert!(!resp.contains("is connected"), "got: {resp}");
}

// SECURITY (CSRF / local actors, RFC 8252 s8.3): other local processes connect to the loopback port while
// a sign-in waits (a port scanner's `GET /` and TLS ClientHello were observed). Each such connection, and
// a /callback carrying a different state, gets a 404 and the listen keeps waiting, so only Atlassian's
// redirect for this attempt ends it. The client reads each reply to EOF before the next connection; the
// OUTER 10s guard fails the test rather than hanging it.
#[tokio::test]
async fn listen_for_callback_ignores_local_probes_and_stale_callbacks_until_the_genuine_redirect_arrives(
) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let client = tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let exchange = |request: &[u8]| {
            let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(request).unwrap();
            let mut resp = Vec::new();
            let _ = s.read_to_end(&mut resp);
            String::from_utf8_lossy(&resp).into_owned()
        };
        [
            exchange(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            exchange(&[0x16, 0x03, 0x01, 0x00, 0xf1, 0x01]),
            exchange(b"GET /callback?code=forged&state=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            exchange(
                b"GET /callback?code=the-code&state=the-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            ),
        ]
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            listen_for_callback(listener, deadline, &AtomicBool::new(false), "the-state")
        }),
    )
    .await;
    assert!(res.is_ok(), "listen_for_callback hung past the outer guard");
    assert_eq!(res.unwrap().unwrap(), Ok("the-code".to_string()));
    let [probe, hello, forged, genuine] = client.await.unwrap();
    assert!(
        probe.starts_with("HTTP/1.1 404 Not Found\r\n"),
        "got: {probe}"
    );
    assert!(
        hello.is_empty() || hello.starts_with("HTTP/1.1 404 Not Found\r\n"),
        "got: {hello}"
    );
    assert!(
        forged.starts_with("HTTP/1.1 404 Not Found\r\n"),
        "got: {forged}"
    );
    assert!(genuine.starts_with("HTTP/1.1 200 OK\r\n"), "got: {genuine}");
    assert!(genuine.contains("received your sign-in"), "got: {genuine}");
}

// Cancel on Atlassian's consent screen redirects with error=access_denied under our state: the listen
// ends with its own code (never a generic failure) and the browser page says access was not received,
// never that the sign-in was.
#[tokio::test]
async fn listen_for_callback_ends_a_denied_consent_with_its_own_code_and_a_no_access_page() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let client = tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(
            b"GET /callback?error=access_denied&error_description=User%20did%20not%20authorize%20the%20request&state=the-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .unwrap();
        let mut resp = String::new();
        let _ = s.read_to_string(&mut resp);
        resp
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let got = tokio::task::spawn_blocking(move || {
        listen_for_callback(listener, deadline, &AtomicBool::new(false), "the-state")
    })
    .await
    .unwrap();
    let resp = client.await.unwrap();
    assert_eq!(got, Err(JiraFailure::ConsentDenied));
    assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"), "got: {resp}");
    assert!(resp.contains("did not receive Jira access"), "got: {resp}");
    assert!(!resp.contains("received your sign-in"), "got: {resp}");
}

// Cancel: the user abandons a pending sign-in, so the listen must stop polling and release the
// port at its next iteration, not wait out the deadline. The deadline is 30s away and an OUTER 5s guard
// fails the test if the listen ignores the bit; the elapsed bound pins "within one poll" of the set.
#[tokio::test]
async fn listen_for_callback_returns_cancelled_when_the_bit_is_set_mid_wait() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let setter = std::sync::Arc::clone(&cancel);
    let set_at = tokio::task::spawn_blocking(move || {
        // A fixed wait: the listen changes nothing the test can observe while it polls an empty
        // port, so no signal marks it mid-wait. A run slow enough to set the bit before the
        // listen starts still passes, without proving the mid-wait check.
        std::thread::sleep(Duration::from_millis(300));
        setter.store(true, Ordering::SeqCst);
        Instant::now()
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    let res = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || {
            let r = listen_for_callback(listener, deadline, &cancel, "the-state");
            (r, Instant::now())
        }),
    )
    .await;
    assert!(
        res.is_ok(),
        "listen_for_callback ignored the cancel bit and kept waiting for the deadline"
    );
    let (got, returned_at) = res.unwrap().unwrap();
    let set_at = set_at.await.unwrap();
    assert_eq!(got, Err(JiraFailure::Cancelled));
    assert!(
        returned_at.saturating_duration_since(set_at) < Duration::from_millis(1500),
        "the cancel should be honoured within one poll of being set"
    );
}

// Cancel while the listen is reading an accepted connection that sends nothing: the read is
// sliced, so the bit is seen within a slice rather than after the whole per-connection read budget
// (5s), which would hold the port and the connect panel's load guard. The client connects BEFORE the
// listen starts, so accept takes it on the first poll and the bit is set mid-read; the outer 5s guard
// fails the test rather than hanging it.
#[tokio::test]
async fn listen_for_callback_honours_cancel_while_reading_a_silent_connection() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let _silent = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap(); // connects, sends nothing
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let setter = std::sync::Arc::clone(&cancel);
    let set_at = tokio::task::spawn_blocking(move || {
        // A fixed wait: a silent client cannot see the listen accept it, so no signal marks the
        // listen mid-read. A run slow enough to set the bit before the accept still passes,
        // without proving the sliced read checks it.
        std::thread::sleep(Duration::from_millis(300));
        setter.store(true, Ordering::SeqCst);
        Instant::now()
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    let res = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || {
            let r = listen_for_callback(listener, deadline, &cancel, "the-state");
            (r, Instant::now())
        }),
    )
    .await;
    assert!(
        res.is_ok(),
        "listen_for_callback ignored the cancel bit while reading a silent connection"
    );
    let (got, returned_at) = res.unwrap().unwrap();
    let set_at = set_at.await.unwrap();
    assert_eq!(got, Err(JiraFailure::Cancelled));
    assert!(
        returned_at.saturating_duration_since(set_at) < Duration::from_secs(1),
        "the cancel should be honoured within a second even mid-read"
    );
}

// A well-formed callback that arrives only AFTER the deadline is never accepted: the budget guard runs
// before each accept, so a late redirect cannot resurrect a timed-out sign-in. Deterministic: the
// deadline passes first, then the request is sent and sits in the live listener's backlog, where accept()
// would take it at once if the guard didn't run first.
#[tokio::test]
async fn listen_for_callback_rejects_a_callback_after_the_deadline() {
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let deadline = Instant::now() + Duration::from_millis(300);
    while Instant::now() < deadline {
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
    }
    let mut late = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    late.write_all(
        b"GET /callback?code=the-code&state=the-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    )
    .unwrap();
    let res = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            listen_for_callback(listener, deadline, &AtomicBool::new(false), "the-state")
        }),
    )
    .await;
    assert!(res.is_ok(), "listen_for_callback hung past the outer guard");
    assert_eq!(res.unwrap().unwrap(), Err(JiraFailure::CallbackTimeout));
}

// The cancel records only its kind: exactly one `oauth cancelled` line with no detail, so no code,
// state or token can ride along in the diagnostics log. Also pins that the bit the listen polls is set.
#[test]
fn oauth_cancel_logs_only_the_kind() {
    let js = JiraSession::default();
    let capture = ThreadLogCapture::start();
    request_oauth_cancel(&js);
    assert_eq!(capture.lines(), vec!["oauth cancelled".to_string()]);
    assert!(js.oauth_cancel.load(Ordering::SeqCst));
}

#[test]
fn oauth_callback_timeout_is_120_seconds() {
    assert_eq!(OAUTH_CALLBACK_TIMEOUT, Duration::from_secs(120));
}

// ---- a browser sign-in overtaken before its stamp -------------------------------------------

// The requests a browser sign-in makes, in order: the relay's token exchange, Atlassian's site
// listing, then /myself on the one site the fixture lists.
const RELAY_LINE: &str = "POST /relay";
const SITES_LINE: &str = "GET /oauth/token/accessible-resources";

fn myself_line() -> String {
    format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself")
}

// Where sign-in A is held while the test acts: in the browser launch, at the consent screen with
// its listener up, or awaiting the relay's exchange or the site listing.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Moment {
    Opening,
    Consent,
    Exchange,
    Listing,
}

impl Moment {
    // A sign-in held before the exchange still holds the relay, so one that wrongly goes on
    // waits there until the test releases it rather than finishing early.
    fn held_route(self) -> &'static str {
        match self {
            Moment::Listing => SITES_LINE,
            Moment::Opening | Moment::Consent | Moment::Exchange => RELAY_LINE,
        }
    }
}

// What a sign-in ended with, named so a failed assertion shows `Ok("Connected")`.
fn sign_in_outcome(
    result: Result<OAuthBeginResult, JiraFailure>,
) -> Result<&'static str, JiraFailure> {
    result.map(|begun| match begun {
        OAuthBeginResult::Connected { .. } => "Connected",
        OAuthBeginResult::ChooseSite { .. } => "ChooseSite",
    })
}

// The kind and site of the session the app holds now.
fn current_sign_in(state: &JiraSession) -> Option<(&'static str, String)> {
    match lock_field(&state.session).current.as_ref()? {
        Session::Basic { site, .. } => Some(("basic", site.clone())),
        Session::OAuth { site_url, .. } => Some(("oauth", site_url.clone())),
    }
}

// Waits out the credential save a connected sign-in queued, so the leg's root is not removed
// while the save worker writes in it.
fn await_saved(updates: &std::sync::mpsc::Receiver<Value>) {
    while updates
        .recv_timeout(Duration::from_secs(5))
        .expect("the connected sign-in's save settles")["credentials"]["savePending"]
        == true
    {}
}

// One request on its own connection to a sign-in's loopback port, read to the listener's close.
fn loopback_exchange(port: u16, target: &str) -> String {
    use std::io::{Read, Write};
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
        .unwrap();
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response
}

// A browser sign-in running on its own task as the command runs it, on a loopback port the test
// bound, with its consent URL handed to the test instead of a browser.
struct BrowserSignIn {
    port: u16,
    consent_urls: std::sync::mpsc::Receiver<String>,
    updates: std::sync::mpsc::Receiver<Value>,
    task: tauri::async_runtime::JoinHandle<Result<OAuthBeginResult, JiraFailure>>,
}

impl BrowserSignIn {
    // The CSRF state of the consent URL the sign-in opened.
    fn consent_state(&self) -> String {
        let url = self
            .consent_urls
            .recv_timeout(Duration::from_secs(5))
            .expect("the sign-in opens its consent page");
        reqwest::Url::parse(&url)
            .unwrap()
            .query_pairs()
            .find(|(key, _)| key == "state")
            .map(|(_, value)| value.into_owned())
            .expect("the consent URL carries a state")
    }

    // Returns once the listener answers, which it does only after the sign-in has opened the
    // browser and gone on to listen.
    fn probe(&self) {
        let response = loopback_exchange(self.port, "/probe");
        assert!(response.starts_with("HTTP/1.1 404"), "got: {response}");
    }

    fn send_callback(&self, csrf_state: &str) {
        loopback_exchange(
            self.port,
            &format!("/callback?code=synthetic-code&state={csrf_state}"),
        );
    }

    // Leaves the callback in the listener's accept queue: a sign-in that stops has dropped its
    // listener, while one that wrongly goes on reads the callback at once.
    fn queue_callback(&self, csrf_state: &str) -> Option<std::net::TcpStream> {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", self.port)).ok()?;
        let _ = stream.write_all(
            format!(
                "GET /callback?code=synthetic-code&state={csrf_state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            )
            .as_bytes(),
        );
        Some(stream)
    }

    async fn outcome(&mut self) -> Result<&'static str, JiraFailure> {
        sign_in_outcome((&mut self.task).await.unwrap())
    }
}

// Sign-in A held at a moment, with what lets it go on.
struct HeldSignIn {
    sign_in: BrowserSignIn,
    moment: Moment,
    csrf_state: String,
    opened: Option<std::sync::mpsc::Sender<()>>,
}

// One leg: a fresh app, its fixture held at `moment`'s route, and the sign-ins run on it.
struct SignInLeg {
    app: tauri::App<tauri::test::MockRuntime>,
    store: std::sync::Arc<MemoryStore>,
    root: std::path::PathBuf,
    server: crate::test_support::ScriptedServer,
    arrived: std::sync::mpsc::Receiver<()>,
    release: std::sync::mpsc::Sender<()>,
}

impl SignInLeg {
    fn new(label: &str, held_route: &str) -> Self {
        let app = tauri::test::mock_app();
        assert!(app.manage(JiraSession::default()));
        let (store, root, server, arrived, release) =
            browser_sign_in_fixture(&app.state(), label, held_route);
        SignInLeg {
            app,
            store,
            root,
            server,
            arrived,
            release,
        }
    }

    // Starts a browser sign-in on this leg's app. With `opened`, its browser launch waits for the
    // test's word before it reports the browser open.
    fn start(&self, opened: Option<std::sync::mpsc::Receiver<()>>) -> BrowserSignIn {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (url_sender, consent_urls) = std::sync::mpsc::channel();
        let (observer, updates) = test_status_channel();
        let handle = self.app.handle().clone();
        let task = tauri::async_runtime::spawn(async move {
            let state = handle.state::<JiraSession>();
            sign_in_through_browser(
                &state,
                observer,
                move || Ok(listener),
                move |url| {
                    let _ = url_sender.send(url.to_string());
                    if let Some(opened) = opened {
                        let _ = opened.recv_timeout(Duration::from_secs(5));
                    }
                    true
                },
            )
            .await
        });
        BrowserSignIn {
            port,
            consent_urls,
            updates,
            task,
        }
    }

    // Starts sign-in A and holds it at `moment`, where the test acts.
    fn hold_sign_in_at(&self, moment: Moment) -> HeldSignIn {
        let (opened, launch_wait) = match moment {
            Moment::Opening => {
                let (opened, launch_wait) = std::sync::mpsc::channel();
                (Some(opened), Some(launch_wait))
            }
            Moment::Consent | Moment::Exchange | Moment::Listing => (None, None),
        };
        let sign_in = self.start(launch_wait);
        let csrf_state = sign_in.consent_state();
        if moment != Moment::Opening {
            sign_in.probe();
        }
        if matches!(moment, Moment::Exchange | Moment::Listing) {
            sign_in.send_callback(&csrf_state);
            self.arrived
                .recv_timeout(Duration::from_secs(5))
                .expect("the sign-in reaches the held request");
        }
        HeldSignIn {
            sign_in,
            moment,
            csrf_state,
            opened,
        }
    }

    // Lets the held sign-in go on and returns it with what it ended with.
    async fn go_on(&self, held: HeldSignIn) -> (Result<&'static str, JiraFailure>, BrowserSignIn) {
        let HeldSignIn {
            mut sign_in,
            moment,
            csrf_state,
            opened,
        } = held;
        let queued = match moment {
            Moment::Opening => sign_in.queue_callback(&csrf_state),
            Moment::Consent => {
                sign_in.send_callback(&csrf_state);
                None
            }
            Moment::Exchange | Moment::Listing => None,
        };
        if let Some(opened) = opened {
            let _ = opened.send(());
        }
        let _ = self.release.send(());
        let outcome = sign_in.outcome().await;
        drop(queued);
        (outcome, sign_in)
    }

    fn state(&self) -> tauri::State<'_, JiraSession> {
        self.app.state()
    }

    fn stored(&self) -> Option<Vec<u8>> {
        lock_field(&self.store.0).clone()
    }

    fn remove(self) {
        std::fs::remove_dir_all(&self.root).unwrap();
    }
}

// A begin that fails before the browser opens: it binds a port of its own and the launch fails.
async fn begin_that_cannot_open(state: &JiraSession) -> Result<&'static str, JiraFailure> {
    sign_in_outcome(
        sign_in_through_browser(
            state,
            test_status_channel().0,
            || std::net::TcpListener::bind("127.0.0.1:0"),
            |_| false,
        )
        .await,
    )
}

#[tokio::test]
async fn a_disconnect_before_the_stamp_stops_the_jira_sign_in() {
    for (moment, lines) in [
        (Moment::Consent, vec![]),
        (Moment::Exchange, vec![RELAY_LINE.to_string()]),
        (
            Moment::Listing,
            vec![RELAY_LINE.to_string(), SITES_LINE.to_string()],
        ),
        (Moment::Opening, vec![]),
    ] {
        let leg = SignInLeg::new(&format!("disconnect-{moment:?}"), moment.held_route());
        let held = leg.hold_sign_in_at(moment);
        let (observer, cleanup) = test_status_channel();
        disconnect_session(&leg.state(), observer).await.unwrap();
        let (a, _) = leg.go_on(held).await;
        assert_eq!(a, Err(JiraFailure::Superseded), "{moment:?}");
        assert_eq!(
            cleanup.recv_timeout(Duration::from_secs(5)).unwrap()["credentials"]["cleanupPending"],
            false,
            "{moment:?}"
        );
        assert_eq!(current_sign_in(&leg.state()), None, "{moment:?}");
        assert_eq!(leg.stored(), None, "{moment:?}");
        assert_eq!(leg.server.request_lines(), lines, "{moment:?}");
        leg.remove();
    }
}

#[tokio::test]
async fn a_cancel_before_the_stamp_stops_the_jira_sign_in() {
    for (label, moment, failed_begin, lines) in [
        (
            "exchange",
            Moment::Exchange,
            false,
            vec![RELAY_LINE.to_string()],
        ),
        (
            "listing",
            Moment::Listing,
            false,
            vec![RELAY_LINE.to_string(), SITES_LINE.to_string()],
        ),
        (
            "exchange-failed-begin",
            Moment::Exchange,
            true,
            vec![RELAY_LINE.to_string()],
        ),
        ("opening", Moment::Opening, false, vec![]),
    ] {
        let leg = SignInLeg::new(&format!("cancel-{label}"), moment.held_route());
        let saved = leg.stored();
        let held = leg.hold_sign_in_at(moment);
        request_oauth_cancel(&leg.state());
        if failed_begin {
            assert_eq!(
                begin_that_cannot_open(&leg.state()).await,
                Err(JiraFailure::BrowserOpenFailed),
                "{label}"
            );
        }
        let (a, _) = leg.go_on(held).await;
        assert_eq!(a, Err(JiraFailure::Cancelled), "{label}");
        assert_eq!(current_sign_in(&leg.state()), None, "{label}");
        assert_eq!(leg.stored(), saved, "{label}");
        assert_eq!(leg.server.request_lines(), lines, "{label}");
        leg.remove();
    }
}

#[tokio::test]
async fn a_newer_sign_in_before_the_stamp_supersedes_the_jira_sign_in() {
    for moment in [Moment::Consent, Moment::Exchange, Moment::Listing] {
        let leg = SignInLeg::new(&format!("basic-{moment:?}"), moment.held_route());
        *lock_field(&leg.state().myself_for_test) = Some(std::sync::Arc::new(|_, _, _| {
            Ok(JiraAccount {
                id: "synthetic-account-id".into(),
                name: "Basic User".into(),
            })
        }));
        let held = leg.hold_sign_in_at(moment);
        let (observer, basic_updates) = test_status_channel();
        jira_connect(
            leg.state(),
            "second.atlassian.net".into(),
            "b@example.test".into(),
            "synthetic-b".into(),
            observer,
        )
        .await
        .expect("the email-and-token sign-in connects");
        let (a, _) = leg.go_on(held).await;
        assert_eq!(a, Err(JiraFailure::Superseded), "Basic at {moment:?}");
        assert_eq!(
            current_sign_in(&leg.state()),
            Some(("basic", "second.atlassian.net".to_string())),
            "Basic at {moment:?}"
        );
        await_saved(&basic_updates);
        assert!(
            !String::from_utf8_lossy(&leg.stored().unwrap_or_default())
                .contains("synthetic-refresh"),
            "Basic at {moment:?}: the overtaken sign-in's refresh token is never stored"
        );
        leg.remove();
    }
    for (moment, lines) in [
        (
            Moment::Exchange,
            vec![
                RELAY_LINE.to_string(),
                RELAY_LINE.to_string(),
                SITES_LINE.to_string(),
                myself_line(),
            ],
        ),
        (
            Moment::Listing,
            vec![
                RELAY_LINE.to_string(),
                SITES_LINE.to_string(),
                RELAY_LINE.to_string(),
                SITES_LINE.to_string(),
                myself_line(),
            ],
        ),
    ] {
        let leg = SignInLeg::new(&format!("oauth-{moment:?}"), moment.held_route());
        let held = leg.hold_sign_in_at(moment);
        let mut b = leg.start(None);
        let b_state = b.consent_state();
        b.probe();
        let (a, _) = leg.go_on(held).await;
        assert_eq!(a, Err(JiraFailure::Superseded), "OAuth at {moment:?}");
        b.send_callback(&b_state);
        assert_eq!(b.outcome().await, Ok("Connected"), "OAuth at {moment:?}");
        assert_eq!(leg.server.request_lines(), lines, "OAuth at {moment:?}");
        await_saved(&b.updates);
        leg.remove();
    }
}

#[tokio::test]
async fn a_sign_in_that_fails_before_consent_does_not_supersede_the_jira_sign_in() {
    for (label, moment) in [("port", Moment::Consent), ("browser", Moment::Exchange)] {
        let leg = SignInLeg::new(&format!("failed-begin-{label}"), moment.held_route());
        let held = leg.hold_sign_in_at(moment);
        let b = if moment == Moment::Consent {
            let a_port = held.sign_in.port;
            sign_in_outcome(
                sign_in_through_browser(
                    &leg.state(),
                    test_status_channel().0,
                    move || std::net::TcpListener::bind(("127.0.0.1", a_port)),
                    |_| panic!("a begin that cannot bind never opens the browser"),
                )
                .await,
            )
        } else {
            begin_that_cannot_open(&leg.state()).await
        };
        let expected_b = if moment == Moment::Consent {
            JiraFailure::PortInUse
        } else {
            JiraFailure::BrowserOpenFailed
        };
        assert_eq!(b, Err(expected_b), "{label}");
        let (a, a_sign_in) = leg.go_on(held).await;
        assert_eq!(a, Ok("Connected"), "{label}");
        assert_eq!(
            current_sign_in(&leg.state()),
            Some(("oauth", "second.atlassian.net".to_string())),
            "{label}"
        );
        assert_eq!(
            leg.server.request_lines(),
            vec![
                RELAY_LINE.to_string(),
                SITES_LINE.to_string(),
                myself_line()
            ],
            "{label}"
        );
        await_saved(&a_sign_in.updates);
        leg.remove();
    }
}

#[tokio::test]
async fn a_cancel_from_an_earlier_sign_in_does_not_stop_the_jira_sign_in() {
    let leg = SignInLeg::new("cancel-earlier", RELAY_LINE);
    request_oauth_cancel(&leg.state());
    let mut a = leg.start(None);
    let csrf_state = a.consent_state();
    let queued = a.queue_callback(&csrf_state);
    let _ = leg.release.send(());
    assert_eq!(a.outcome().await, Ok("Connected"));
    drop(queued);
    assert_eq!(
        current_sign_in(&leg.state()),
        Some(("oauth", "second.atlassian.net".to_string()))
    );
    assert_eq!(
        leg.server.request_lines(),
        vec![
            RELAY_LINE.to_string(),
            SITES_LINE.to_string(),
            myself_line()
        ]
    );
    await_saved(&a.updates);
    leg.remove();
}
