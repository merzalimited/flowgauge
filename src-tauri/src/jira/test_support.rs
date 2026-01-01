use super::oauth::{oauth_session, oauth_tokens};
use super::session::{
    install_session, resolve_session, CredentialStatus, JiraAccount, Session, SessionStatus,
};
use super::transport::RequestAuth;
use super::*;
use crate::jira_credentials::{self, CredentialIssue};
use crate::test_support::{
    isolated_test_owner, json_response, scripted_http_server, scripted_http_server_holding,
    ScriptedServer,
};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::ipc::Channel;

pub(super) struct MemoryStore(pub(super) Mutex<Option<Vec<u8>>>);

impl crate::jira_credentials::CredentialStore for MemoryStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(lock_field(&self.0).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        *lock_field(&self.0) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        *lock_field(&self.0) = None;
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub(super) enum ReplacementSaveFault {
    None,
    Write,
    Readback,
}

pub(super) struct ReplacementFailureStore {
    pub(super) item: Mutex<Option<Vec<u8>>>,
    pub(super) save_fault: Mutex<ReplacementSaveFault>,
    pub(super) readback_fault: AtomicBool,
    pub(super) reject_delete: AtomicBool,
    pub(super) reject_delete_readback: AtomicBool,
    pub(super) delete_calls: std::sync::atomic::AtomicUsize,
    pub(super) held_delete:
        Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
}

impl crate::jira_credentials::CredentialStore for ReplacementFailureStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        if self.readback_fault.swap(false, Ordering::SeqCst) {
            return Err(CredentialIssue::Unavailable);
        }
        Ok(lock_field(&self.item).clone())
    }

    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        match *lock_field(&self.save_fault) {
            ReplacementSaveFault::Write => Err(CredentialIssue::Unavailable),
            fault => {
                *lock_field(&self.item) = Some(bytes.to_vec());
                if matches!(fault, ReplacementSaveFault::Readback) {
                    self.readback_fault.store(true, Ordering::SeqCst);
                }
                Ok(())
            }
        }
    }

    fn delete(&self) -> Result<(), CredentialIssue> {
        self.delete_calls.fetch_add(1, Ordering::SeqCst);
        if let Some((entered, release)) = lock_field(&self.held_delete).take() {
            entered.send(()).unwrap();
            release.recv().unwrap();
        }
        if self.reject_delete.load(Ordering::SeqCst) {
            return Err(CredentialIssue::IncompleteForget);
        }
        *lock_field(&self.item) = None;
        if self.reject_delete_readback.swap(false, Ordering::SeqCst) {
            self.readback_fault.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
}

pub(super) fn replacement_fixture(
    name: &str,
    fault: ReplacementSaveFault,
) -> (
    JiraSession,
    std::sync::Arc<ReplacementFailureStore>,
    std::path::PathBuf,
) {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(ReplacementFailureStore {
        item: Mutex::new(Some(saved)),
        save_fault: Mutex::new(fault),
        readback_fault: AtomicBool::new(false),
        reject_delete: AtomicBool::new(false),
        reject_delete_readback: AtomicBool::new(false),
        delete_calls: std::sync::atomic::AtomicUsize::new(0),
        held_delete: Mutex::new(None),
    });
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-replacement-{name}-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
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
    (state, store, root)
}

// Installs a session the way a sign-in without a refresh token does: a manual session carries
// its encoded record, an OAuth session carries none.
pub(super) async fn install_for_test(
    state: &JiraSession,
    mine: u64,
    session: Session,
) -> Result<CredentialStatus, JiraFailure> {
    let record = match &session {
        Session::Basic {
            site, email, token, ..
        } => Some(jira_credentials::encode_record(
            site.clone(),
            email.clone(),
            token.clone(),
        )),
        Session::OAuth { .. } => None,
    };
    install_session(state, mine, session, record).await
}

pub(super) async fn install_replacement_basic(
    state: &JiraSession,
    site: &str,
    email: &str,
    token: String,
    observer: Channel<SessionStatus>,
) -> CredentialStatus {
    let mine = {
        let mut cell = lock_field(&state.session);
        cell.epoch += 1;
        cell.observer = Some(observer);
        cell.epoch
    };
    install_for_test(
        state,
        mine,
        Session::Basic {
            site: site.into(),
            email: email.into(),
            token,
            account: JiraAccount::default(),
        },
    )
    .await
    .unwrap()
}

pub(super) struct LoggingMemoryStore(pub(super) Mutex<Option<Vec<u8>>>);

impl crate::jira_credentials::CredentialStore for LoggingMemoryStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        assert!(std::thread::current()
            .name()
            .is_some_and(|name| name.starts_with("jira-credential-")));
        log::info!("credential-worker: load");
        Ok(lock_field(&self.0).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        assert_eq!(std::thread::current().name(), Some("jira-credential-save"));
        log::info!("credential-worker: save");
        *lock_field(&self.0) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        assert_eq!(
            std::thread::current().name(),
            Some("jira-credential-delete")
        );
        log::info!("credential-worker: delete");
        *lock_field(&self.0) = None;
        Ok(())
    }
}

pub(super) const FIRST_CLOUDID: &str = "1324a887-8877-4dc0-a8e4-abc123def456";
pub(super) const SECOND_CLOUDID: &str = "2324a887-8877-4dc0-a8e4-abc123def456";

// Gives the session a store holding a saved manual record, under an app-data root of its own.
fn persist_saved_manual_record(
    state: &JiraSession,
    label: &str,
) -> (std::sync::Arc<MemoryStore>, std::path::PathBuf) {
    let saved = jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(MemoryStore(Mutex::new(Some(saved))));
    let root = std::env::temp_dir().join(format!(
        "flowgauge-1515-sign-in-{label}-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    *lock_field(&state.persistence) = Some(std::sync::Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    (store, root)
}

// A session whose store holds a saved manual record, with Atlassian's endpoints scripted: the
// accessible-resources answer lists `sites` as (cloudid, host, name), and /myself answers only
// for `myself_cloudid`.
pub(super) fn oauth_sign_in_fixture(
    state: &JiraSession,
    label: &str,
    sites: &[(&str, &str, &str)],
    myself_cloudid: &str,
) -> (
    std::sync::Arc<MemoryStore>,
    std::path::PathBuf,
    ScriptedServer,
) {
    let (store, root) = persist_saved_manual_record(state, label);
    let resources: Vec<Value> = sites
        .iter()
        .map(|(cloudid, host, name)| {
            json!({
                "id": cloudid,
                "url": format!("https://{host}"),
                "name": name,
                "scopes": ["read:jira-work"]
            })
        })
        .collect();
    let server = scripted_http_server(vec![
        (
            "GET /oauth/token/accessible-resources".into(),
            json_response(200, &json!(resources)),
        ),
        (
            format!("GET /ex/jira/{myself_cloudid}/rest/api/3/myself"),
            json_response(
                200,
                &json!({"accountId": "synthetic-account-id", "displayName": "Synthetic User"}),
            ),
        ),
    ]);
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    (store, root, server)
}

// A whole browser sign-in's fixture: a saved manual record in the store, and the relay, a site
// listing of one site (`second.atlassian.net`) and its /myself scripted, with the first request to
// `held_route` held until the test releases it.
pub(super) fn browser_sign_in_fixture(
    state: &JiraSession,
    label: &str,
    held_route: &str,
) -> (
    std::sync::Arc<MemoryStore>,
    std::path::PathBuf,
    ScriptedServer,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Sender<()>,
) {
    let (store, root) = persist_saved_manual_record(state, label);
    let (server, arrived, release) = scripted_http_server_holding(
        vec![
            (
                "POST /relay".into(),
                json_response(
                    200,
                    &json!({"access_token": "synthetic-access", "refresh_token": "synthetic-refresh", "expires_in": 3600}),
                ),
            ),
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
                format!("GET /ex/jira/{FIRST_CLOUDID}/rest/api/3/myself"),
                json_response(
                    200,
                    &json!({"accountId": "synthetic-account-id", "displayName": "Synthetic User"}),
                ),
            ),
        ],
        held_route,
    );
    *lock_field(&state.oauth_origin_for_test) = Some(server.base.clone());
    (store, root, server, arrived, release)
}

pub(super) fn test_status_channel() -> (
    Channel<SessionStatus>,
    std::sync::mpsc::Receiver<serde_json::Value>,
) {
    let (sender, receiver) = std::sync::mpsc::channel();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            let value = serde_json::from_str(&json).expect("status channel JSON");
            let _ = sender.send(value);
        }
        Ok(())
    });
    (channel, receiver)
}

pub(super) struct SaveDeleteBarrierStore {
    pub(super) save_entered: std::sync::mpsc::Sender<()>,
    pub(super) save_release: Mutex<std::sync::mpsc::Receiver<()>>,
    pub(super) delete_entered: std::sync::mpsc::Sender<()>,
    pub(super) delete_release: Mutex<std::sync::mpsc::Receiver<()>>,
    pub(super) item: Mutex<Option<Vec<u8>>>,
}

impl crate::jira_credentials::CredentialStore for SaveDeleteBarrierStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(lock_field(&self.item).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        self.save_entered.send(()).unwrap();
        lock_field(&self.save_release).recv().unwrap();
        *lock_field(&self.item) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        self.delete_entered.send(()).unwrap();
        lock_field(&self.delete_release).recv().unwrap();
        *lock_field(&self.item) = None;
        Ok(())
    }
}

pub(super) struct FirstSaveBarrierStore {
    pub(super) first: AtomicBool,
    pub(super) entered: std::sync::mpsc::Sender<()>,
    pub(super) release: Mutex<std::sync::mpsc::Receiver<()>>,
    pub(super) item: Mutex<Option<Vec<u8>>>,
    pub(super) deletes: std::sync::atomic::AtomicUsize,
}

impl crate::jira_credentials::CredentialStore for FirstSaveBarrierStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(lock_field(&self.item).clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        if self.first.swap(false, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            lock_field(&self.release).recv().unwrap();
        }
        *lock_field(&self.item) = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        self.deletes.fetch_add(1, Ordering::SeqCst);
        *lock_field(&self.item) = None;
        Ok(())
    }
}

pub(super) fn refuse_delete_worker_launch(_task: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    Err(std::io::Error::other("injected worker launch failure"))
}

// ---- composed-pull fixtures (run_pull driven against a ScriptedServer) --------------------

// The three endpoint route keys. LISTING stops at the `?` because the `fields` value is
// percent-encoded: a prefix pins the endpoint without restating the encoding.
pub(super) const LISTING: &str = "GET /rest/agile/1.0/board/42/issue?";
pub(super) const BULK: &str = "POST /rest/api/3/changelog/bulkfetch";

// One page of the per-issue feed, param order exactly as fetch_changelog builds the URL — so a
// route key here is also the assertion that the right page was asked for.
pub(super) fn changelog_route(key: &str, start_at: u64) -> String {
    format!("GET /rest/api/3/issue/{key}/changelog?maxResults=100&startAt={start_at}")
}

// One page of the per-issue /changelog feed: one status transition per `to`. `created` is a
// STRING, which is the only shape this transport's normaliser accepts. EVERY page carries a
// `total`: startat_done stops on isLast, an empty page or a present total reached, and a route
// re-serves the same response on every hit — a page with no terminator would drain to
// changelog-overflow at 250 ms a page instead of failing fast.
pub(super) fn per_issue_page(tos: &[&str], total: u64) -> Value {
    let values: Vec<Value> = tos
        .iter()
        .map(|to| {
            json!({
                "created": PER_ISSUE_CREATED,
                "items": [{ "field": "status", "fieldId": "status", "fromString": "To Do", "toString": to }],
            })
        })
        .collect();
    json!({ "values": values, "total": total })
}

// The per-issue `created` every fixture page serves; it passes through VERBATIM, offset and all.
pub(super) const PER_ISSUE_CREATED: &str = "2026-03-01T09:00:00.000+0100";

// One single-page bulk answer (no nextPageToken) from (issueId, tos) entries: one history per
// `to`, in the envelope flatten_bulk_page reads. `created` is an INTEGER epoch, which is the
// only shape this transport's normaliser accepts.
pub(super) fn bulk_page(entries: &[(&str, &[&str])]) -> Value {
    let logs: Vec<Value> = entries
        .iter()
        .map(|(issue_id, tos)| {
            let histories: Vec<Value> = tos
                .iter()
                .map(|to| {
                    json!({
                        "created": BULK_CREATED_MS,
                        "items": [{ "field": "status", "fieldId": "status", "fromString": "To Do", "toString": to }],
                    })
                })
                .collect();
            json!({ "issueId": issue_id, "changeHistories": histories })
        })
        .collect();
    json!({ "issueChangeLogs": logs })
}

// The bulk `created` every fixture page serves: inside the accept window
// [CHANGELOG_MIN_EPOCH_MS, now + 1 day], so it normalises rather than failing loud…
pub(super) const BULK_CREATED_MS: i64 = 1_772_442_000_000;
// …to exactly this, HAND-COMPUTED from iso_utc_from_epoch_ms' format (UTC, milliseconds, Z):
// 1_772_442_000_000 ms is 20514 days plus 32400 s, i.e. 2026-03-02T09:00:00Z.
pub(super) const BULK_CREATED_ISO: &str = "2026-03-02T09:00:00.000Z";

// The expected canonical history, HAND-AUTHORED in the shape build_history emits — never
// produced by running the parser over the fixture, which would only prove the parser agrees
// with itself.
pub(super) fn canonical(created: &str, to: &str) -> Value {
    json!({
        "created": created,
        "author": { "displayName": Value::Null },
        "items": [{ "field": "status", "fieldId": "status", "fromString": "To Do", "toString": to }],
    })
}

// A 429 refusal carrying Jira's RateLimit-Reason and Retry-After headers.
pub(super) fn too_many_requests(reason: &str, retry_after_s: u64) -> String {
    format!(
        "HTTP/1.1 429 Too Many Requests\r\nRateLimit-Reason: {reason}\r\nRetry-After: {retry_after_s}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

// A 429 refusal carrying Jira's RateLimit-Reason and a RateLimit header instead of a Retry-After.
pub(super) fn too_many_requests_with_rate_limit(reason: &str, rate_limit: &str) -> String {
    format!(
        "HTTP/1.1 429 Too Many Requests\r\nRateLimit-Reason: {reason}\r\nRateLimit: {rate_limit}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

// A renewable Connect with Jira (OAuth) credential, from a session built the way renewal/tests.rs
// builds one. The credential holds the session only weakly, so the caller keeps the session alive.
pub(super) fn oauth_request_auth() -> (JiraSession, RequestAuth) {
    let state = JiraSession::default();
    *lock_field(&state.persistence) = Some(Arc::new(JiraPersistence {
        store: Arc::new(MemoryStore(std::sync::Mutex::new(None))),
        block_path: std::env::temp_dir().join("flowgauge-unused-restore-block"),
        gate: Arc::new(tokio::sync::Mutex::new(())),
        _owner: isolated_test_owner(),
    }));
    let tokens = oauth_tokens(
        &json!({"access_token": "access-1", "refresh_token": "refresh-1", "expires_in": 3600}),
        tokio::time::Instant::now(),
    )
    .unwrap();
    let session = oauth_session(
        &state,
        FIRST_CLOUDID.into(),
        "second.atlassian.net".into(),
        JiraAccount::default(),
        tokens,
    )
    .unwrap();
    lock_field(&state.session).current = Some(session);
    let (auth, ..) = resolve_session(&state, "second.atlassian.net").unwrap();
    assert!(matches!(auth, RequestAuth::OAuth { .. }), "renewable OAuth");
    (state, auth)
}
