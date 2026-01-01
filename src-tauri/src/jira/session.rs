use super::cache::clear_changelog_cache;
use super::failure::JiraFailure;
use super::oauth::{end_oauth_attempt, oauth_api_base};
use super::renewal::{restore_oauth, retire_oauth, start_oauth_renewal, OAuthRenewal};
use super::transport::{get_json, RequestAuth};
use super::validate::{valid_cloudid, valid_site};
use super::JiraSession;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

pub(super) use crate::auth_epoch::commit_if_current;
use crate::auth_epoch::EpochCell;
use crate::diagnostics::{event_line, result_detail};
use crate::http::http_client;
use crate::jira_credentials::{self, CredentialIssue, JiraPersistence};
use crate::sync::lock_field;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::State;

// The active session stays in Rust memory and never returns credentials to page state or logs.
// A validated sign-in may also be saved in the native OS credential store: a manual connection's
// site, email and token, or a Connect with Jira sign-in's cloudid, site and refresh token. The
// current OAuth pair remains native-only and renews through the confidential relay.
//
// SECURITY: site/email/token live in ONE Mutex<Option<Session>>, so a command racing
// a reconnect cannot observe a TORN combination (e.g. the new site paired with the old
// token), sending one tenant's credential to another tenant's host — the exact thing
// resolve_site exists to prevent. A torn read/write is type-level unrepresentable: every
// observer sees either the whole pre-connect session or the whole post-connect session,
// never a mix.
// The session slot, plus a monotonic auth epoch, behind ONE Mutex. `epoch` counts auth events: every
// login attempt stamps it, every successful install bumps it, and every disconnect bumps it. A
// parked OAuth login stamps the epoch it began under so a stale in-flight commit (a network await
// elapsed) can fence itself out (CWE-613), and the install bump means the value a pull ran under
// names exactly one installed credential, which is what the changelog cache keys on.
// Folding `epoch` INTO the session cell — not a separate AtomicU64 — makes "epoch is only ever
// touched while holding the session guard" TYPE-enforced: you can't name `g.epoch` without holding
// `g`, so the "checked outside the lock" foot-gun is unrepresentable.
#[derive(Default)]
pub(super) struct SessionCell {
    pub(super) current: Option<Session>,
    pub(super) epoch: u64,
    pub(super) credentials: CredentialStatus,
    pub(super) restore_attempted: bool,
    // Whether the last restore failed without Jira answering it, or on a server error: the one
    // failure a retry may repeat.
    pub(super) restore_unreachable: bool,
    pub(super) observer: Option<Channel<SessionStatus>>,
}

impl EpochCell for SessionCell {
    type Session = Session;
    fn slot_and_epoch(&mut self) -> (&mut Option<Session>, &mut u64) {
        (&mut self.current, &mut self.epoch)
    }
}

// The connected tenant's credential, as ONE atomic unit (see the SECURITY note above). Deliberately
// does NOT derive Debug — the header invariant is that the token/access token is never logged, and
// a derived Debug impl would print it verbatim the moment anyone `{:?}`-formats a Session or its
// Mutex. Clone is derived so resolve_session can snapshot the whole session out under one lock.
#[derive(Clone)]
pub(super) enum Session {
    Basic {
        site: String,
        email: String,
        token: String,
        account: JiraAccount,
    },
    // OAuth tenant and credential facts share the identity epoch. Generation advances only on
    // rotation; attempt also advances on a completed failure so concurrent refusals join it.
    OAuth {
        cloudid: String,
        access: String,
        site_url: String,
        account: JiraAccount,
        refresh: Option<String>,
        expires_at: tokio::time::Instant,
        renew_at: tokio::time::Instant,
        generation: u64,
        attempt: u64,
        last_result: Option<Result<(), CredentialIssue>>,
        timer_enabled: bool,
        renewal: Option<Arc<OAuthRenewal>>,
    },
}

// The signed-in Jira account, as /myself names it. It carries no credential and rides the session
// status so the webview can tell whose data a saved copy holds.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub(crate) struct JiraAccount {
    pub(crate) id: String,
    pub(crate) name: String,
}

#[derive(Serialize)]
pub struct ConnectInfo {
    #[serde(rename = "displayName")]
    pub(super) display_name: String,
    pub(super) credentials: CredentialStatus,
}

// Pin the credential to the tenant captured at connect: an authed command's `site` arg must
// equal the connected site. Without this the in-memory Basic token could be directed at any
// (attacker-registrable) *.atlassian.net host, since valid_site only checks the SHAPE, not the
// identity, of the host. Pure so it's unit-tested.
pub(super) fn resolve_site<'a>(
    connected: Option<&'a str>,
    requested: &str,
) -> Result<&'a str, JiraFailure> {
    match connected {
        None => Err(JiraFailure::NotConnected),
        Some(s) if s == requested => Ok(s),
        Some(_) => Err(JiraFailure::SiteMismatch),
    }
}

fn basic_auth(email: &str, token: &str) -> String {
    format!("Basic {}", STANDARD.encode(format!("{email}:{token}")))
}

// Resolve the active session into the three request primitives every authed command
// needs: the Authorization header, an HTTP client (redirects disabled), and the
// https://{site} base, plus the auth epoch that credential is current under. The token comes only
// from the in-memory session (set at connect).
// Sync, and no lock is held across an .await: ONE guard is taken, the whole Session is
// cloned into a local snapshot, and the guard is dropped before any network call — the
// token never leaves these locals beyond the Basic header. Callers keep their own
// valid_site / valid_project guards — those gate per-command args before this runs.
pub(super) fn resolve_session(
    state: &JiraSession,
    site: &str,
) -> Result<(RequestAuth, reqwest::Client, String, u64), JiraFailure> {
    // Clone the whole Session out under ONE lock, then drop the guard — the fields below are
    // therefore a mutually-consistent snapshot (never a torn mix of two tenants). The epoch is read
    // from that SAME guard for the same reason: a second acquisition could observe a reconnect's
    // bump and pair the OLD credential's fetch with the NEW epoch, so the changelog cache would
    // commit under a fingerprint that doesn't describe the credential that produced it.
    let (snapshot, epoch) = {
        let g = lock_field(&state.session);
        (g.current.clone(), g.epoch)
    };
    match snapshot.ok_or(JiraFailure::NotConnected)? {
        Session::Basic {
            site: conn_site,
            email,
            token,
            ..
        } => {
            // Pin to the tenant captured at connect: reject a `site` arg that doesn't match the
            // connected session so the Basic credential can only ever be sent to the host the
            // user authed against (valid_site checks the host SHAPE; this checks its identity).
            resolve_site(Some(&conn_site), site)?;
            Ok((
                RequestAuth::Fixed(basic_auth(&email, &token)),
                http_client().map_err(|_| JiraFailure::ClientInit)?,
                format!("https://{site}"),
                epoch,
            ))
        }
        Session::OAuth {
            cloudid,
            access,
            site_url,
            renewal,
            ..
        } => {
            // Pin the arg to the connected host (defense-in-depth, mirrors Basic) even though the
            // OAuth base is derived from the STORED cloudid, not the arg — a command can't
            // redirect it.
            resolve_site(Some(&site_url), site)?;
            if !valid_cloudid(&cloudid) {
                return Err(JiraFailure::InvalidCloudid);
            }
            Ok((
                renewal.map_or_else(
                    || RequestAuth::Fixed(format!("Bearer {access}")),
                    |owner| RequestAuth::OAuth { owner, epoch },
                ),
                http_client().map_err(|_| JiraFailure::ClientInit)?,
                oauth_api_base(state, &cloudid),
                epoch,
            ))
        }
    }
}

// Thin logging wrapper over jira_connect_impl: records the OUTCOME (ok / error-kind), never the
// token, email, or display name. Splitting the impl out keeps the body's `?`/early-returns intact
// (no re-indent) while still logging every failure path — the most useful line for a tester report.
#[tauri::command]
pub async fn jira_connect(
    state: State<'_, JiraSession>,
    site: String,
    email: String,
    token: String,
    on_status: Channel<SessionStatus>,
) -> Result<ConnectInfo, JiraFailure> {
    let result = jira_connect_impl(state, site, email, token, on_status).await;
    log::info!("{}", event_line("connect", &result_detail(&result)));
    result
}

async fn jira_connect_impl(
    state: State<'_, JiraSession>,
    site: String,
    email: String,
    token: String,
    on_status: Channel<SessionStatus>,
) -> Result<ConnectInfo, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    let record = jira_credentials::encode_record(site.clone(), email.clone(), token.clone());
    if matches!(record, Err(CredentialIssue::Corrupt)) {
        return Err(JiraFailure::InvalidCredential);
    }
    end_oauth_attempt(&state);
    let my_epoch = begin_credential_attempt(&state, on_status);
    let account = authenticate_basic(&state, &site, &email, &token).await?;
    let display_name = account.name.clone();
    let credentials = install_session(
        &state,
        my_epoch,
        Session::Basic {
            site,
            email,
            token,
            account,
        },
        Some(record),
    )
    .await?;
    Ok(ConnectInfo {
        display_name,
        credentials,
    })
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    pub(super) remembered: bool,
    pub(super) issue: Option<CredentialIssue>,
    pub(super) save_pending: bool,
    pub(super) cleanup_pending: bool,
    pub(super) restore_pending: bool,
    // Which sign-in method Jira refused; read only while the issue is auth-failed or forbidden.
    #[serde(skip)]
    pub(super) refused_method: Option<&'static str>,
}

impl PartialEq for CredentialStatus {
    fn eq(&self, other: &Self) -> bool {
        self.remembered == other.remembered
            && self.issue.as_ref().map(std::mem::discriminant)
                == other.issue.as_ref().map(std::mem::discriminant)
            && self.save_pending == other.save_pending
            && self.cleanup_pending == other.cleanup_pending
            && self.restore_pending == other.restore_pending
            && self.refused_method == other.refused_method
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub(super) connected: bool,
    site: Option<String>,
    method: Option<&'static str>,
    account: Option<JiraAccount>,
    pub(super) credentials: CredentialStatus,
}

// Callers other than the OAuth grant end the OAuth attempt first.
pub(super) fn begin_credential_attempt(
    state: &JiraSession,
    observer: Channel<SessionStatus>,
) -> u64 {
    let mut cell = lock_field(&state.session);
    retire_oauth(&cell);
    cell.epoch += 1;
    cell.observer = Some(observer);
    if cell.credentials.save_pending || cell.credentials.restore_pending {
        cell.credentials.save_pending = false;
        cell.credentials.restore_pending = false;
        cell.credentials.issue = Some(CredentialIssue::Interrupted);
    }
    if cell.credentials.cleanup_pending && cell.credentials.issue.is_none() {
        cell.credentials.issue = Some(CredentialIssue::Interrupted);
    }
    cell.epoch
}

pub(super) fn session_snapshot(cell: &SessionCell) -> SessionStatus {
    let (site, method, account) = match cell.current.as_ref() {
        Some(Session::Basic { site, account, .. }) => {
            (Some(site.clone()), Some("basic"), Some(account.clone()))
        }
        Some(Session::OAuth {
            site_url, account, ..
        }) => (Some(site_url.clone()), Some("oauth"), Some(account.clone())),
        None => (
            None,
            cell.credentials.refused_method.filter(|_| {
                matches!(
                    cell.credentials.issue,
                    Some(CredentialIssue::AuthFailed | CredentialIssue::Forbidden)
                )
            }),
            None,
        ),
    };
    SessionStatus {
        connected: site.is_some(),
        site,
        method,
        account,
        credentials: cell.credentials.clone(),
    }
}

pub(super) fn send_status(observer: Option<Channel<SessionStatus>>, status: SessionStatus) {
    if let Some(channel) = observer {
        let _ = channel.send(status);
    }
}

pub(super) fn finish_restore(
    cell: &std::sync::Arc<Mutex<SessionCell>>,
    mine: u64,
    update: impl FnOnce(&mut SessionCell),
) {
    let notification = {
        let mut guard = lock_field(cell);
        if guard.epoch != mine {
            return;
        }
        update(&mut guard);
        guard.credentials.restore_pending = false;
        (guard.observer.clone(), session_snapshot(&guard))
    };
    send_status(notification.0, notification.1);
}

pub(super) fn clear_current_block(persistence: &JiraPersistence) -> Result<(), CredentialIssue> {
    let block = jira_credentials::establish_restore_block(&persistence.block_path)?;
    if jira_credentials::clear_restore_block(&persistence.block_path, block).is_ok() {
        return Ok(());
    }
    match jira_credentials::establish_restore_block(&persistence.block_path) {
        Ok(_) => Err(CredentialIssue::Filesystem),
        Err(_) => Err(CredentialIssue::Unconfirmed),
    }
}

pub(super) fn apply_delete_result(
    credentials: &mut CredentialStatus,
    persistence: &JiraPersistence,
    result: Result<(), CredentialIssue>,
    issue_after_cleanup: Option<CredentialIssue>,
) {
    match result {
        Ok(()) => match clear_current_block(persistence) {
            Ok(()) => {
                credentials.cleanup_pending = false;
                credentials.issue = issue_after_cleanup;
            }
            Err(issue) => {
                if !matches!(credentials.issue, Some(CredentialIssue::RestoreBlockFailed)) {
                    credentials.issue = Some(issue);
                }
            }
        },
        Err(issue) => {
            if !matches!(credentials.issue, Some(CredentialIssue::RestoreBlockFailed)) {
                credentials.issue = Some(issue);
            }
        }
    }
}

pub(super) fn finish_delete(
    cell: &std::sync::Arc<Mutex<SessionCell>>,
    persistence: &JiraPersistence,
    cleanup_epoch: u64,
    cleanup_generation: Option<u64>,
    issue_after_cleanup: Option<CredentialIssue>,
) {
    let current =
        || delete_generation_matches(&lock_field(cell), cleanup_epoch, cleanup_generation);
    let result = persistence.delete_verified(current);
    if matches!(result, Err(CredentialIssue::Interrupted)) {
        return;
    }
    let notification = {
        let mut state = lock_field(cell);
        if !delete_generation_matches(&state, cleanup_epoch, cleanup_generation) {
            return;
        }
        apply_delete_result(
            &mut state.credentials,
            persistence,
            result,
            issue_after_cleanup,
        );
        (state.observer.clone(), session_snapshot(&state))
    };
    send_status(notification.0, notification.1);
}

fn save_generation_matches(cell: &SessionCell, epoch: u64, generation: Option<u64>) -> bool {
    let current_generation = match &cell.current {
        Some(Session::OAuth { generation, .. }) => Some(*generation),
        _ => None,
    };
    cell.epoch == epoch && current_generation == generation
}

fn delete_generation_matches(cell: &SessionCell, epoch: u64, generation: Option<u64>) -> bool {
    match generation {
        Some(generation) => save_generation_matches(cell, epoch, Some(generation)),
        None => cell.epoch == epoch,
    }
}

pub(super) fn queue_save(
    cell: std::sync::Arc<Mutex<SessionCell>>,
    persistence: std::sync::Arc<JiraPersistence>,
    installed_epoch: u64,
    installed_generation: Option<u64>,
    bytes: Vec<u8>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let guard = persistence.gate.clone().lock_owned().await;
        let worker_cell = cell.clone();
        let worker_persistence = persistence.clone();
        let (completion, completed) = tokio::sync::oneshot::channel::<()>();
        let launched = std::thread::Builder::new()
            .name("jira-credential-save".into())
            .spawn(move || {
                let _completion = completion;
                let current = || {
                    save_generation_matches(
                        &lock_field(&worker_cell),
                        installed_epoch,
                        installed_generation,
                    )
                };
                let result = worker_persistence.save_verified(&bytes, current);
                if matches!(result, Err(CredentialIssue::Interrupted)) {
                    return;
                }
                if let Err(issue) = result {
                    let notification = {
                        let mut state = lock_field(&worker_cell);
                        if !save_generation_matches(&state, installed_epoch, installed_generation) {
                            return;
                        }
                        state.credentials.remembered = false;
                        state.credentials.save_pending = false;
                        state.credentials.cleanup_pending = true;
                        state.credentials.issue = Some(issue);
                        (state.observer.clone(), session_snapshot(&state))
                    };
                    send_status(notification.0, notification.1);
                    finish_delete(
                        &worker_cell,
                        &worker_persistence,
                        installed_epoch,
                        None,
                        Some(issue),
                    );
                    drop(guard);
                    return;
                }
                let notification = {
                    let mut state = lock_field(&worker_cell);
                    if !save_generation_matches(&state, installed_epoch, installed_generation) {
                        return;
                    }
                    state.credentials.save_pending = false;
                    match clear_current_block(&worker_persistence) {
                        Ok(()) => {
                            state.credentials.remembered = true;
                            state.credentials.issue = None;
                        }
                        Err(issue) => {
                            state.credentials.issue = Some(issue);
                        }
                    }
                    (state.observer.clone(), session_snapshot(&state))
                };
                send_status(notification.0, notification.1);
                drop(guard);
            });
        if launched.is_err() {
            let notification = {
                let mut state = lock_field(&cell);
                if !save_generation_matches(&state, installed_epoch, installed_generation) {
                    return;
                }
                state.credentials.save_pending = false;
                state.credentials.cleanup_pending = true;
                state.credentials.issue = Some(CredentialIssue::Unavailable);
                (state.observer.clone(), session_snapshot(&state))
            };
            send_status(notification.0, notification.1);
        }
        let _ = completed.await;
    })
}

pub(super) fn queue_delete(
    cell: std::sync::Arc<Mutex<SessionCell>>,
    persistence: std::sync::Arc<JiraPersistence>,
    cleanup_epoch: u64,
    cleanup_generation: Option<u64>,
    issue_after_cleanup: Option<CredentialIssue>,
) {
    drop(queue_delete_with_launcher(
        cell,
        persistence,
        cleanup_epoch,
        cleanup_generation,
        issue_after_cleanup,
        launch_delete_worker,
    ));
}

fn launch_delete_worker(task: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("jira-credential-delete".into())
        .spawn(task)
        .map(|_| ())
}

pub(super) fn queue_delete_with_launcher(
    cell: std::sync::Arc<Mutex<SessionCell>>,
    persistence: std::sync::Arc<JiraPersistence>,
    cleanup_epoch: u64,
    cleanup_generation: Option<u64>,
    issue_after_cleanup: Option<CredentialIssue>,
    launch: fn(Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let guard = persistence.gate.clone().lock_owned().await;
        let worker_cell = cell.clone();
        let worker_persistence = persistence.clone();
        let task = Box::new(move || {
            finish_delete(
                &worker_cell,
                &worker_persistence,
                cleanup_epoch,
                cleanup_generation,
                issue_after_cleanup,
            );
            drop(guard);
        });
        if launch(task).is_err() {
            let notification = {
                let mut state = lock_field(&cell);
                if !delete_generation_matches(&state, cleanup_epoch, cleanup_generation) {
                    return;
                }
                state.credentials.cleanup_pending = true;
                if !matches!(
                    state.credentials.issue,
                    Some(CredentialIssue::RestoreBlockFailed)
                ) {
                    state.credentials.issue = Some(CredentialIssue::IncompleteForget);
                }
                (state.observer.clone(), session_snapshot(&state))
            };
            send_status(notification.0, notification.1);
        }
    })
}

// Install `session` and settle what the credential store holds for it. `record` is the encoded
// record to save: Some(Ok) saves it, Some(Err) retires any saved sign-in and reports that issue at
// once, and None means the sign-in gave nothing to remember, so any saved sign-in is retired and
// the status reports not-issued once that cleanup finishes.
pub(super) async fn install_session(
    state: &JiraSession,
    mine: u64,
    session: Session,
    record: Option<Result<Vec<u8>, CredentialIssue>>,
) -> Result<CredentialStatus, JiraFailure> {
    let persistence = lock_field(&state.persistence)
        .clone()
        .ok_or(JiraFailure::StorageUnconfigured)?;
    let encoded_issue = record
        .as_ref()
        .and_then(|result| result.as_ref().err().copied());
    let save_pending = record.as_ref().is_some_and(Result::is_ok);
    let cleanup_pending = record.is_none() || encoded_issue.is_some();
    let cell = state.session.clone();
    let barrier_persistence = persistence.clone();
    let (installed_epoch, installed_generation, installed_renewal, credentials) =
        tauri::async_runtime::spawn_blocking(move || {
            let mut guard = lock_field(&cell);
            if guard.epoch != mine {
                return Err(JiraFailure::Superseded);
            }
            drop(
                jira_credentials::establish_restore_block(&barrier_persistence.block_path)
                    .map_err(|_| JiraFailure::StorageBlockFailed)?,
            );
            commit_if_current(&mut guard, mine, session).map_err(|_| JiraFailure::Superseded)?;
            guard.restore_attempted = true;
            guard.credentials = CredentialStatus {
                remembered: false,
                issue: encoded_issue,
                save_pending,
                cleanup_pending,
                restore_pending: false,
                refused_method: None,
            };
            let installed_epoch = guard.epoch;
            let (installed_generation, installed_renewal) = match &guard.current {
                Some(Session::OAuth {
                    generation,
                    renewal,
                    ..
                }) => (Some(*generation), renewal.clone()),
                _ => (None, None),
            };
            let credentials = guard.credentials.clone();
            let notification = (guard.observer.clone(), session_snapshot(&guard));
            drop(guard);
            send_status(notification.0, notification.1);
            Ok((
                installed_epoch,
                installed_generation,
                installed_renewal,
                credentials,
            ))
        })
        .await
        .map_err(|_| JiraFailure::StorageBlockFailed)??;
    if let Some(owner) = installed_renewal {
        start_oauth_renewal(owner, installed_epoch);
    }
    match record {
        Some(Ok(bytes)) => drop(queue_save(
            state.session.clone(),
            persistence,
            installed_epoch,
            installed_generation,
            bytes,
        )),
        Some(Err(issue)) => queue_delete(
            state.session.clone(),
            persistence,
            installed_epoch,
            installed_generation,
            Some(issue),
        ),
        None => queue_delete(
            state.session.clone(),
            persistence,
            installed_epoch,
            installed_generation,
            Some(CredentialIssue::NotIssued),
        ),
    }
    Ok(credentials)
}

pub(super) async fn authenticate_basic(
    _state: &JiraSession,
    site: &str,
    email: &str,
    token: &str,
) -> Result<JiraAccount, JiraFailure> {
    #[cfg(test)]
    if let Some(request) = lock_field(&_state.myself_for_test).clone() {
        return request(site, email, token);
    }
    let client = http_client().map_err(|_| JiraFailure::ClientInit)?;
    let auth = RequestAuth::Fixed(basic_auth(email, token));
    let url = reqwest::Url::parse(&format!("https://{site}/rest/api/3/myself"))
        .map_err(|_| JiraFailure::BadUrl)?;
    let no_cancel = AtomicBool::new(false);
    let me = get_json(&client, url, &auth, "/myself", &no_cancel).await?;
    Ok(myself_account(&me))
}

// The account /myself names; an absent id or name reads as empty.
pub(super) fn myself_account(me: &Value) -> JiraAccount {
    let text = |key: &str| {
        me.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    JiraAccount {
        id: text("accountId"),
        name: text("displayName"),
    }
}

pub(super) async fn restore_saved_once(state: &JiraSession) {
    let (mine, observer, pending) = {
        let mut cell = lock_field(&state.session);
        if cell.restore_attempted {
            return;
        }
        cell.restore_attempted = true;
        cell.credentials.restore_pending = true;
        (cell.epoch, cell.observer.clone(), session_snapshot(&cell))
    };
    run_restore(state, mine, observer, pending).await;
}

// Retry a saved sign-in whose last restore could not reach Jira. Any other state, a restore
// already running or a Disconnect cleanup included, declines it with nothing changed.
pub(super) async fn retry_saved_restore(state: &JiraSession) -> bool {
    let (mine, observer, pending) = {
        let mut cell = lock_field(&state.session);
        let admitted = cell.current.is_none()
            && !cell.credentials.restore_pending
            && !cell.credentials.cleanup_pending
            && matches!(cell.credentials.issue, Some(CredentialIssue::Network))
            && cell.restore_unreachable;
        if !admitted {
            return false;
        }
        cell.credentials.restore_pending = true;
        cell.restore_unreachable = false;
        (cell.epoch, cell.observer.clone(), session_snapshot(&cell))
    };
    run_restore(state, mine, observer, pending).await;
    true
}

async fn run_restore(
    state: &JiraSession,
    mine: u64,
    observer: Option<Channel<SessionStatus>>,
    pending: SessionStatus,
) {
    send_status(observer, pending);
    let Some(persistence) = lock_field(&state.persistence).clone() else {
        finish_restore(&state.session, mine, |_| {});
        return;
    };
    let gate = persistence.gate.clone().lock_owned().await;
    if lock_field(&state.session).epoch != mine {
        return;
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let worker_persistence = persistence.clone();
    let worker_cell = state.session.clone();
    if std::thread::Builder::new()
        .name("jira-credential-restore".into())
        .spawn(move || {
            let result = if lock_field(&worker_cell).epoch != mine {
                Err(CredentialIssue::Interrupted)
            } else {
                worker_persistence.load_if_unblocked()
            };
            let _ = sender.send(result);
            drop(gate);
        })
        .is_err()
    {
        finish_restore(&state.session, mine, |cell| {
            cell.credentials.issue = Some(CredentialIssue::Unavailable);
        });
        return;
    }
    let result = match receiver.await {
        Ok(result) => result,
        Err(_) => Err(CredentialIssue::Unavailable),
    };
    if lock_field(&state.session).epoch != mine {
        return;
    }
    let saved = match result {
        Ok(Some(saved)) => saved,
        Ok(None) => {
            finish_restore(&state.session, mine, |_| {});
            return;
        }
        Err(CredentialIssue::IncompleteForget) => {
            finish_restore(&state.session, mine, |cell| {
                cell.credentials = CredentialStatus {
                    cleanup_pending: true,
                    issue: Some(CredentialIssue::IncompleteForget),
                    ..CredentialStatus::default()
                };
            });
            return;
        }
        Err(CredentialIssue::Interrupted) => {
            finish_restore(&state.session, mine, |_| {});
            return;
        }
        Err(CredentialIssue::Corrupt) | Err(CredentialIssue::TooLarge) => {
            let cell = state.session.clone();
            let path = persistence.block_path.clone();
            if tauri::async_runtime::spawn_blocking(move || {
                finish_restore(&cell, mine, |guard| {
                    guard.credentials.issue =
                        if jira_credentials::establish_restore_block(&path).is_ok() {
                            Some(CredentialIssue::Corrupt)
                        } else {
                            Some(CredentialIssue::Unconfirmed)
                        };
                    guard.credentials.cleanup_pending = true;
                });
            })
            .await
            .is_err()
            {
                finish_restore(&state.session, mine, |cell| {
                    cell.credentials.issue = Some(CredentialIssue::Unavailable);
                });
            }
            return;
        }
        Err(issue) => {
            finish_restore(&state.session, mine, |cell| {
                cell.credentials.issue = Some(issue);
            });
            return;
        }
    };
    if lock_field(&state.session).epoch != mine {
        return;
    }
    let record = match saved {
        jira_credentials::Saved::Basic(record) => record,
        jira_credentials::Saved::OAuth(record) => {
            restore_oauth(state, persistence, mine, record).await;
            return;
        }
    };
    let account = match authenticate_basic(state, &record.site, &record.email, &record.token).await
    {
        Ok(account) => account,
        Err(error) => {
            let issue = restore_issue(&error);
            finish_restore(&state.session, mine, |cell| {
                record_restore_issue(cell, issue, "basic", restore_unreachable(&error));
            });
            return;
        }
    };
    commit_restored(
        state,
        persistence,
        mine,
        Session::Basic {
            site: record.site,
            email: record.email,
            token: record.token,
            account,
        },
    )
    .await;
}

// What a failed /myself check at restore means for the saved sign-in.
pub(super) fn restore_issue(failure: &JiraFailure) -> CredentialIssue {
    match failure {
        JiraFailure::AuthFailed => CredentialIssue::AuthFailed,
        JiraFailure::Forbidden => CredentialIssue::Forbidden,
        _ => CredentialIssue::Network,
    }
}

// Whether a failed restore check had no answer from Jira at all, or a server error.
pub(super) fn restore_unreachable(failure: &JiraFailure) -> bool {
    match failure {
        JiraFailure::NetworkError { .. } => true,
        JiraFailure::HttpStatus { status, .. } => (500..=599).contains(status),
        _ => false,
    }
}

// Record a failed restore, keeping the method only when Jira refused the saved sign-in.
pub(super) fn record_restore_issue(
    cell: &mut SessionCell,
    issue: CredentialIssue,
    method: &'static str,
    unreachable: bool,
) {
    cell.restore_unreachable = unreachable;
    cell.credentials.refused_method = matches!(
        issue,
        CredentialIssue::AuthFailed | CredentialIssue::Forbidden
    )
    .then_some(method);
    cell.credentials.issue = Some(issue);
}

// Install a verified restored session as remembered, unless a forget is pending or the restore
// was superseded.
pub(super) async fn commit_restored(
    state: &JiraSession,
    persistence: std::sync::Arc<JiraPersistence>,
    mine: u64,
    session: Session,
) {
    let cell = state.session.clone();
    let installed = tauri::async_runtime::spawn_blocking(move || {
        let mut installed_renewal = None;
        finish_restore(&cell, mine, |guard| {
            match persistence.blocked() {
                Ok(false) => {}
                Ok(true) => {
                    guard.credentials.cleanup_pending = true;
                    guard.credentials.issue = Some(CredentialIssue::IncompleteForget);
                    return;
                }
                Err(issue) => {
                    guard.credentials.cleanup_pending = true;
                    guard.credentials.issue = Some(issue);
                    return;
                }
            }
            if commit_if_current(guard, mine, session).is_ok() {
                guard.credentials = CredentialStatus {
                    remembered: true,
                    ..CredentialStatus::default()
                };
                if let Some(Session::OAuth {
                    renewal: Some(owner),
                    ..
                }) = &guard.current
                {
                    installed_renewal = Some((owner.clone(), guard.epoch));
                }
            }
        });
        installed_renewal
    })
    .await;
    match installed {
        Ok(Some((owner, epoch))) => start_oauth_renewal(owner, epoch),
        Ok(None) => {}
        Err(_) => finish_restore(&state.session, mine, |cell| {
            cell.credentials.issue = Some(CredentialIssue::Unavailable);
        }),
    }
}

pub(super) async fn disconnect_session(
    state: &JiraSession,
    observer: Channel<SessionStatus>,
) -> Result<SessionStatus, JiraFailure> {
    end_oauth_attempt(state);
    let cleanup_epoch = {
        let mut cell = lock_field(&state.session);
        retire_oauth(&cell);
        cell.current = None;
        cell.epoch += 1;
        cell.restore_attempted = true;
        cell.observer = Some(observer);
        cell.credentials = CredentialStatus {
            remembered: false,
            issue: None,
            save_pending: false,
            cleanup_pending: true,
            restore_pending: false,
            refused_method: None,
        };
        cell.epoch
    };
    *lock_field(&state.pending_oauth) = None;
    clear_changelog_cache(&state.changelog_cache);
    let persistence = lock_field(&state.persistence)
        .clone()
        .ok_or(JiraFailure::StorageUnconfigured)?;
    let cell = state.session.clone();
    let block_path = persistence.block_path.clone();
    let barrier = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = lock_field(&cell);
        if guard.epoch != cleanup_epoch {
            return false;
        }
        if jira_credentials::establish_restore_block(&block_path).is_err() {
            guard.credentials.issue = Some(CredentialIssue::RestoreBlockFailed);
        }
        true
    })
    .await
    .map_err(|_| JiraFailure::StorageBlockFailed)?;
    if barrier && lock_field(&state.session).epoch == cleanup_epoch {
        queue_delete(
            state.session.clone(),
            persistence,
            cleanup_epoch,
            None,
            None,
        );
    }
    Ok(session_snapshot(&lock_field(&state.session)))
}

// First status request may restore a saved connection. Later requests snapshot
// native memory immediately, including while an older secure-store prompt is pending.
#[tauri::command]
pub async fn jira_session_status(
    state: State<'_, JiraSession>,
    on_status: Channel<SessionStatus>,
) -> Result<SessionStatus, JiraFailure> {
    {
        let mut cell = lock_field(&state.session);
        cell.observer = Some(on_status);
    }
    restore_saved_once(&state).await;
    Ok(session_snapshot(&lock_field(&state.session)))
}

// Retry a saved sign-in whose restore could not reach Jira; answers null, making no request, for
// any other state.
#[tauri::command]
pub async fn jira_session_retry(
    state: State<'_, JiraSession>,
    on_status: Channel<SessionStatus>,
) -> Result<Option<SessionStatus>, JiraFailure> {
    {
        let mut cell = lock_field(&state.session);
        cell.observer = Some(on_status);
    }
    Ok(retry_saved_restore(&state)
        .await
        .then(|| session_snapshot(&lock_field(&state.session))))
}

#[tauri::command]
pub async fn jira_disconnect(
    state: State<'_, JiraSession>,
    on_status: Channel<SessionStatus>,
) -> Result<SessionStatus, JiraFailure> {
    let result = disconnect_session(&state, on_status).await;
    log::info!("{}", event_line("disconnect", &result_detail(&result)));
    result
}

#[cfg(test)]
mod tests;
