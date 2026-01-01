use super::failure::JiraFailure;
use super::oauth::{
    oauth_api_base, oauth_myself_account, oauth_relay_url, oauth_session, oauth_tokens, OAuthTokens,
};
use super::session::{
    apply_delete_result, clear_current_block, commit_restored, finish_delete, finish_restore,
    install_session, queue_delete, record_restore_issue, restore_issue, restore_unreachable,
    send_status, session_snapshot, Session, SessionCell,
};
use super::transport::RequestAuth;
use super::JiraSession;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use crate::http::http_client;
use crate::jira_credentials::{self, CredentialIssue, JiraPersistence};
use crate::sync::lock_field;
use serde_json::{json, Value};

pub(super) struct OAuthRenewal {
    pub(super) cell: Weak<Mutex<SessionCell>>,
    pub(super) persistence: Arc<JiraPersistence>,
    pub(super) relay_url: String,
    pub(super) gate: tokio::sync::Mutex<()>,
    pub(super) wake: tokio::sync::Notify,
    pub(super) retired: AtomicBool,
}

#[derive(Clone, Copy)]
pub(super) struct OAuthRequestObservation {
    pub(super) generation: u64,
    pub(super) attempt: u64,
    pub(super) renewal_due: bool,
}

fn oauth_owner_matches(cell: &SessionCell, owner: &Arc<OAuthRenewal>, epoch: u64) -> bool {
    cell.epoch == epoch
        && matches!(&cell.current, Some(Session::OAuth { renewal: Some(current), .. }) if Arc::ptr_eq(current, owner))
}

pub(super) fn request_auth_snapshot(
    auth: &RequestAuth,
) -> Result<(String, Option<OAuthRequestObservation>), JiraFailure> {
    match auth {
        RequestAuth::Fixed(header) => Ok((header.clone(), None)),
        RequestAuth::OAuth { owner, epoch } => {
            let cell = owner.cell.upgrade().ok_or(JiraFailure::Superseded)?;
            let guard = lock_field(&cell);
            if !oauth_owner_matches(&guard, owner, *epoch) {
                return Err(JiraFailure::Superseded);
            }
            let Some(Session::OAuth {
                access,
                generation,
                attempt,
                renew_at,
                expires_at,
                ..
            }) = &guard.current
            else {
                unreachable!()
            };
            let retired = owner.retired.load(Ordering::SeqCst);
            if retired && *expires_at <= tokio::time::Instant::now() {
                return Err(renewal_error(CredentialIssue::AuthFailed));
            }
            Ok((
                format!("Bearer {access}"),
                Some(OAuthRequestObservation {
                    generation: *generation,
                    attempt: *attempt,
                    renewal_due: !retired && *renew_at <= tokio::time::Instant::now(),
                }),
            ))
        }
    }
}

pub(super) fn renewal_error(issue: CredentialIssue) -> JiraFailure {
    match issue {
        CredentialIssue::AuthFailed => JiraFailure::OauthRenewalAuthFailed,
        CredentialIssue::Interrupted => JiraFailure::Superseded,
        CredentialIssue::Unavailable => JiraFailure::OauthRenewalUnavailable,
        CredentialIssue::RestoreBlockFailed => JiraFailure::StorageBlockFailed,
        _ => JiraFailure::OauthRenewalNetwork,
    }
}

fn fail_oauth_renewal(
    owner: &Arc<OAuthRenewal>,
    epoch: u64,
    issue: CredentialIssue,
) -> CredentialIssue {
    let Some(cell) = owner.cell.upgrade() else {
        return CredentialIssue::Interrupted;
    };
    let notification = {
        let mut guard = lock_field(&cell);
        if owner.retired.load(Ordering::SeqCst) || !oauth_owner_matches(&guard, owner, epoch) {
            return CredentialIssue::Interrupted;
        }
        let before = guard.credentials.clone();
        if let Some(Session::OAuth {
            attempt,
            last_result,
            timer_enabled,
            ..
        }) = &mut guard.current
        {
            *attempt += 1;
            *last_result = Some(Err(issue));
            *timer_enabled = false;
        }
        if matches!(issue, CredentialIssue::AuthFailed) {
            retire_oauth(&guard);
            guard.current = None;
            guard.epoch += 1;
            guard.credentials.remembered = false;
            guard.credentials.save_pending = false;
            guard.credentials.issue = Some(CredentialIssue::AuthFailed);
            guard.credentials.refused_method = Some("oauth");
        } else if !guard.credentials.cleanup_pending
            && (matches!(
                guard.credentials.issue,
                None | Some(CredentialIssue::Network)
            ) || (guard.credentials.remembered
                && matches!(guard.credentials.issue, Some(CredentialIssue::Unavailable))))
        {
            guard.credentials.issue = Some(issue);
        }
        (before != guard.credentials).then(|| (guard.observer.clone(), session_snapshot(&guard)))
    };
    owner.wake.notify_waiters();
    if let Some((observer, status)) = notification {
        send_status(observer, status);
    }
    issue
}

fn retire_cancelled_oauth_save(cell: &Arc<Mutex<SessionCell>>, owner: &Arc<OAuthRenewal>) {
    let blocked = jira_credentials::establish_restore_block(&owner.persistence.block_path).is_ok();
    let notification = {
        let mut guard = lock_field(cell);
        if matches!(&guard.current, Some(Session::OAuth { renewal: Some(current), .. }) if Arc::ptr_eq(current, owner))
        {
            guard.credentials.remembered = false;
            guard.credentials.save_pending = false;
            guard.credentials.cleanup_pending = true;
            guard.credentials.issue = Some(if blocked {
                CredentialIssue::Interrupted
            } else {
                CredentialIssue::RestoreBlockFailed
            });
            Some((
                guard.epoch,
                guard.observer.clone(),
                session_snapshot(&guard),
            ))
        } else {
            None
        }
    };
    let retained_epoch = notification.as_ref().map(|(epoch, _, _)| *epoch);
    if let Some((_, observer, status)) = notification {
        send_status(observer, status);
    }
    // The caller holds the persistence gate, so no newer record can have been stored yet.
    let result = owner.persistence.delete_verified(|| true);
    let Some(epoch) = retained_epoch else { return };
    let notification = {
        let mut guard = lock_field(cell);
        if guard.epoch != epoch
            || !matches!(&guard.current, Some(Session::OAuth { renewal: Some(current), .. }) if Arc::ptr_eq(current, owner))
        {
            return;
        }
        apply_delete_result(
            &mut guard.credentials,
            &owner.persistence,
            result,
            Some(CredentialIssue::Interrupted),
        );
        (guard.observer.clone(), session_snapshot(&guard))
    };
    send_status(notification.0, notification.1);
}

fn launch_oauth_rotation_worker(task: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("jira-credential-save".into())
        .spawn(task)
        .map(|_| ())
}

pub(super) fn start_oauth_renewal(owner: Arc<OAuthRenewal>, epoch: u64) {
    drop(tokio::spawn(run_oauth_renewal(owner, epoch)));
}

async fn run_oauth_renewal(owner: Arc<OAuthRenewal>, epoch: u64) {
    loop {
        let notified = owner.wake.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let (deadline, generation, attempt, enabled) = {
            let Some(cell) = owner.cell.upgrade() else {
                return;
            };
            let guard = lock_field(&cell);
            if owner.retired.load(Ordering::SeqCst) || !oauth_owner_matches(&guard, &owner, epoch) {
                return;
            }
            let Some(Session::OAuth {
                renew_at,
                generation,
                attempt,
                timer_enabled,
                ..
            }) = &guard.current
            else {
                return;
            };
            (*renew_at, *generation, *attempt, *timer_enabled)
        };
        if !enabled {
            notified.await;
            continue;
        }
        tokio::select! {
            _ = &mut notified => {},
            _ = tokio::time::sleep_until(deadline) => {
                let _ = renew_oauth(&owner, epoch, generation, attempt).await;
            }
        }
    }
}

pub(super) async fn renew_oauth(
    owner: &Arc<OAuthRenewal>,
    epoch: u64,
    observed_generation: u64,
    observed_attempt: u64,
) -> Result<(), CredentialIssue> {
    renew_oauth_with_launcher(
        owner,
        epoch,
        observed_generation,
        observed_attempt,
        launch_oauth_rotation_worker,
    )
    .await
}

async fn renew_oauth_with_launcher(
    owner: &Arc<OAuthRenewal>,
    epoch: u64,
    observed_generation: u64,
    observed_attempt: u64,
    launch: fn(Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
) -> Result<(), CredentialIssue> {
    let owner = owner.clone();
    tokio::spawn(async move {
        run_oauth_renewal_transaction(owner, epoch, observed_generation, observed_attempt, launch)
            .await
    })
    .await
    .unwrap_or(Err(CredentialIssue::Unavailable))
}

async fn run_oauth_renewal_transaction(
    owner: Arc<OAuthRenewal>,
    epoch: u64,
    observed_generation: u64,
    observed_attempt: u64,
    launch: fn(Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
) -> Result<(), CredentialIssue> {
    let serial = owner.gate.lock().await;
    let cell = owner.cell.upgrade().ok_or(CredentialIssue::Interrupted)?;
    let (refresh, cloudid, site) = {
        let guard = lock_field(&cell);
        if owner.retired.load(Ordering::SeqCst) || !oauth_owner_matches(&guard, &owner, epoch) {
            return Err(CredentialIssue::Interrupted);
        }
        let Some(Session::OAuth {
            refresh: Some(refresh),
            cloudid,
            site_url,
            generation,
            attempt,
            last_result,
            ..
        }) = &guard.current
        else {
            return Err(CredentialIssue::Interrupted);
        };
        if *generation != observed_generation {
            return Ok(());
        }
        if *attempt != observed_attempt {
            return last_result.expect("completed renewal attempts retain their result");
        }
        (refresh.clone(), cloudid.clone(), site_url.clone())
    };
    let client =
        http_client().map_err(|_| fail_oauth_renewal(&owner, epoch, CredentialIssue::Network))?;
    let (payload, payload_receiver) = tokio::sync::oneshot::channel::<(
        OAuthTokens,
        Result<Vec<u8>, CredentialIssue>,
        tokio::sync::OwnedMutexGuard<()>,
    )>();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let (settled, settled_wait) = std::sync::mpsc::channel();
    let worker_owner = owner.clone();
    let worker_cell = cell.clone();
    let launched = launch(Box::new(move || {
        let Ok((tokens, bytes, gate)) = payload_receiver.blocking_recv() else {
            return;
        };
        let cell = worker_cell;
        let current = || {
            !worker_owner.retired.load(Ordering::SeqCst)
                && oauth_owner_matches(&lock_field(&cell), &worker_owner, epoch)
        };
        if !current() {
            let _ = sender.send(Err(CredentialIssue::Interrupted));
            return;
        }
        let save_admitted = std::cell::Cell::new(false);
        let saved = bytes.and_then(|bytes| {
            worker_owner.persistence.save_verified(&bytes, || {
                let allowed = current();
                if allowed {
                    save_admitted.set(true);
                }
                allowed
            })
        });
        if matches!(saved, Err(CredentialIssue::Interrupted)) {
            if save_admitted.get() {
                retire_cancelled_oauth_save(&cell, &worker_owner);
            }
            let _ = sender.send(saved);
            return;
        }
        let (notification, cleanup, result) = {
            let mut guard = lock_field(&cell);
            if worker_owner.retired.load(Ordering::SeqCst)
                || !oauth_owner_matches(&guard, &worker_owner, epoch)
            {
                drop(guard);
                if save_admitted.get() {
                    retire_cancelled_oauth_save(&cell, &worker_owner);
                }
                let _ = sender.send(Err(CredentialIssue::Interrupted));
                return;
            }
            let before = guard.credentials.clone();
            let blocked = saved.is_ok()
                || jira_credentials::establish_restore_block(&worker_owner.persistence.block_path)
                    .is_ok();
            if !blocked {
                guard.credentials.remembered = false;
                guard.credentials.save_pending = false;
                guard.credentials.cleanup_pending = true;
                guard.credentials.issue = Some(CredentialIssue::RestoreBlockFailed);
                if let Some(Session::OAuth {
                    refresh,
                    attempt,
                    last_result,
                    timer_enabled,
                    ..
                }) = &mut guard.current
                {
                    *refresh = tokens.refresh;
                    *attempt += 1;
                    *last_result = Some(Err(CredentialIssue::RestoreBlockFailed));
                    *timer_enabled = false;
                }
            } else {
                let Some(Session::OAuth {
                    access,
                    refresh,
                    expires_at,
                    renew_at,
                    generation,
                    attempt,
                    last_result,
                    timer_enabled,
                    ..
                }) = &mut guard.current
                else {
                    unreachable!()
                };
                *access = tokens.access;
                *refresh = tokens.refresh;
                *expires_at = tokens.expires_at;
                *renew_at = tokens.renew_at;
                *generation += 1;
                *attempt += 1;
                *last_result = Some(Ok(()));
                *timer_enabled = true;
                guard.credentials.save_pending = false;
                match saved {
                    Ok(()) => match clear_current_block(&worker_owner.persistence) {
                        Ok(()) => {
                            guard.credentials.remembered = true;
                            if guard.credentials.cleanup_pending
                                || matches!(
                                    guard.credentials.issue,
                                    None | Some(
                                        CredentialIssue::Network
                                            | CredentialIssue::Unavailable
                                            | CredentialIssue::Readback
                                            | CredentialIssue::TooLarge
                                            | CredentialIssue::Corrupt
                                            | CredentialIssue::Filesystem
                                            | CredentialIssue::Unconfirmed
                                    )
                                )
                            {
                                guard.credentials.cleanup_pending = false;
                                guard.credentials.issue = None;
                            }
                        }
                        Err(issue) => {
                            guard.credentials.issue = Some(issue);
                        }
                    },
                    Err(issue) => {
                        guard.credentials.remembered = false;
                        guard.credentials.cleanup_pending = true;
                        guard.credentials.issue = Some(issue);
                    }
                }
            }
            let notification = (before != guard.credentials)
                .then(|| (guard.observer.clone(), session_snapshot(&guard)));
            (
                notification,
                saved.err(),
                if blocked {
                    Ok(())
                } else {
                    Err(CredentialIssue::RestoreBlockFailed)
                },
            )
        };
        worker_owner.wake.notify_waiters();
        if let Some((observer, status)) = notification {
            send_status(observer, status);
        }
        let _ = sender.send(result);
        // The transaction releases the rotation mutex before cleanup can wait on a native prompt.
        let _ = settled_wait.recv();
        if let Some(issue) = cleanup {
            finish_delete(&cell, &worker_owner.persistence, epoch, None, Some(issue));
        }
        drop(gate);
    }));
    if launched.is_err() {
        return Err(fail_oauth_renewal(
            &owner,
            epoch,
            CredentialIssue::Unavailable,
        ));
    }

    if owner.retired.load(Ordering::SeqCst)
        || !oauth_owner_matches(&lock_field(&cell), &owner, epoch)
    {
        return Err(CredentialIssue::Interrupted);
    }
    let tokens = refresh_oauth_token(&client, &owner.relay_url, &refresh)
        .await
        .map_err(|issue| fail_oauth_renewal(&owner, epoch, issue))?;
    let bytes = jira_credentials::encode_oauth_record(
        cloudid,
        site,
        tokens
            .refresh
            .clone()
            .expect("refresh grants require a refresh token"),
    );
    let gate = owner.persistence.gate.clone().lock_owned().await;
    if owner.retired.load(Ordering::SeqCst)
        || !oauth_owner_matches(&lock_field(&cell), &owner, epoch)
    {
        return Err(CredentialIssue::Interrupted);
    }
    payload
        .send((tokens, bytes, gate))
        .map_err(|_| CredentialIssue::Unavailable)?;
    let result = receiver.await.unwrap_or(Err(CredentialIssue::Unavailable));
    drop(serial);
    let _ = settled.send(());
    result
}

pub(super) fn retire_oauth(cell: &SessionCell) {
    if let Some(Session::OAuth {
        renewal: Some(owner),
        ..
    }) = &cell.current
    {
        owner.retired.store(true, Ordering::SeqCst);
        owner.wake.notify_waiters();
    }
}

// Trade a saved refresh token for a fresh pair through the relay, which adds the client secret.
// A 400, 401 or 403 is Atlassian refusing the token; every other failure may be transient, so it
// reads as a network issue and the saved record is left for the next start. The response body of
// a failure is never read, so no token or relay text can reach a status or a log.
async fn refresh_oauth_token(
    client: &reqwest::Client,
    relay_url: &str,
    refresh: &str,
) -> Result<OAuthTokens, CredentialIssue> {
    refresh_oauth_token_classified(client, relay_url, refresh)
        .await
        .map_err(|(issue, _)| issue)
}

// The refresh, with whether its failure was the relay being unreachable: no answer at all, or a
// server error.
async fn refresh_oauth_token_classified(
    client: &reqwest::Client,
    relay_url: &str,
    refresh: &str,
) -> Result<OAuthTokens, (CredentialIssue, bool)> {
    let response = client
        .post(relay_url)
        .json(&json!({ "grant_type": "refresh_token", "refresh_token": refresh }))
        .send()
        .await
        .map_err(|_| (CredentialIssue::Network, true))?;
    let status = response.status();
    if matches!(status.as_u16(), 400 | 401 | 403) {
        return Err((CredentialIssue::AuthFailed, false));
    }
    if !status.is_success() {
        return Err((CredentialIssue::Network, status.is_server_error()));
    }
    let token_json: Value = response
        .json()
        .await
        .map_err(|_| (CredentialIssue::Network, false))?;
    match oauth_tokens(&token_json, tokio::time::Instant::now()) {
        Ok(tokens) if tokens.refresh.is_some() => Ok(tokens),
        _ => Err((CredentialIssue::Network, false)),
    }
}

// Replace the stored record with the rotated one and read it back. Atlassian invalidates the old
// refresh token on rotation, so this runs before anything else can fail. It takes no restore
// block: if the app dies first, the old token is still stored and Atlassian honours it briefly.
// A disconnect or newer sign-in since `mine` writes nothing and returns Interrupted.
async fn save_rotated(
    cell: std::sync::Arc<Mutex<SessionCell>>,
    persistence: std::sync::Arc<JiraPersistence>,
    mine: u64,
    bytes: Vec<u8>,
) -> Result<(), CredentialIssue> {
    let gate = persistence.gate.clone().lock_owned().await;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("jira-credential-save".into())
        .spawn(move || {
            let result = persistence.save_verified(&bytes, || lock_field(&cell).epoch == mine);
            let _ = sender.send(result);
            drop(gate);
        })
        .map_err(|_| CredentialIssue::Unavailable)?;
    receiver.await.unwrap_or(Err(CredentialIssue::Unavailable))
}

// Restore a saved Connect with Jira sign-in: refresh through the relay, store the rotated refresh
// token, then check the site still answers before the session is installed. The refresh token
// stays with the access token in native memory after installation.
pub(super) async fn restore_oauth(
    state: &JiraSession,
    persistence: std::sync::Arc<JiraPersistence>,
    mine: u64,
    record: jira_credentials::StoredOAuth,
) {
    let client = match http_client().map_err(|_| JiraFailure::ClientInit) {
        Ok(client) => client,
        Err(error) => {
            let issue = restore_issue(&error);
            finish_restore(&state.session, mine, |cell| {
                cell.credentials.issue = Some(issue);
            });
            return;
        }
    };
    let tokens =
        match refresh_oauth_token_classified(&client, &oauth_relay_url(state), &record.refresh)
            .await
        {
            Ok(tokens) => tokens,
            Err((issue, unreachable)) => {
                finish_restore(&state.session, mine, |cell| {
                    record_restore_issue(cell, issue, "oauth", unreachable);
                });
                return;
            }
        };
    let saved = match jira_credentials::encode_oauth_record(
        record.cloudid.clone(),
        record.site.clone(),
        tokens
            .refresh
            .clone()
            .expect("refresh grants require a refresh token"),
    ) {
        Ok(bytes) => save_rotated(state.session.clone(), persistence.clone(), mine, bytes).await,
        Err(issue) => Err(issue),
    };
    if matches!(saved, Err(CredentialIssue::Interrupted)) {
        return;
    }
    let no_cancel = AtomicBool::new(false);
    let account = match oauth_myself_account(
        &client,
        &format!("Bearer {}", tokens.access),
        &oauth_api_base(state, &record.cloudid),
        &no_cancel,
    )
    .await
    {
        Ok(account) => account,
        Err(error) => {
            // An unsaved rotation leaves only the spent token stored, so that record is retired and
            // the save issue outranks the Jira one. The restore block comes first, so an exit during
            // the deletion cannot let the next start load the spent record.
            if let Err(issue) = saved {
                let cell = state.session.clone();
                let block_path = persistence.block_path.clone();
                let barrier = tauri::async_runtime::spawn_blocking(move || {
                    finish_restore(&cell, mine, |guard| {
                        guard.credentials.issue =
                            if jira_credentials::establish_restore_block(&block_path).is_ok() {
                                Some(issue)
                            } else {
                                Some(CredentialIssue::RestoreBlockFailed)
                            };
                        guard.credentials.cleanup_pending = true;
                    });
                })
                .await;
                if barrier.is_err() {
                    finish_restore(&state.session, mine, |cell| {
                        cell.credentials.issue = Some(issue);
                    });
                    return;
                }
                if lock_field(&state.session).epoch == mine {
                    queue_delete(state.session.clone(), persistence, mine, None, Some(issue));
                }
                return;
            }
            let issue = restore_issue(&error);
            finish_restore(&state.session, mine, |cell| {
                record_restore_issue(cell, issue, "oauth", restore_unreachable(&error));
            });
            return;
        }
    };
    let session = oauth_session(state, record.cloudid, record.site, account, tokens)
        .expect("restore has configured persistence");
    match saved {
        Ok(()) => commit_restored(state, persistence, mine, session).await,
        // The rotated token was not stored and the stored one is spent, so the session lasts
        // this run: the replacement path reports the issue and retires the stale record.
        Err(issue) => {
            if install_session(state, mine, session, Some(Err(issue)))
                .await
                .is_err()
            {
                finish_restore(&state.session, mine, |cell| {
                    cell.credentials.issue = Some(issue);
                });
            }
        }
    }
}

#[cfg(test)]
mod tests;
