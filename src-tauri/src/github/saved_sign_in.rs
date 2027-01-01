// The GitHub sign-in remembered across restarts. The secure store holds one record, the refresh
// token GitHub last issued. A start trades the refresh token for a new pair and asks `/user` for
// the login and account ID. The store is written on named threads that hold the gate, so a store
// that hangs never blocks an async worker. A command waits for it at most STORE_WAIT and reports `unconfirmed` past that. Jira's invariant holds: a store
// write happens only while the restore block stands, and the block is cleared only under the cell
// lock, once a readback shows the store holds this sign-in's record or nothing. The epoch and, for
// a record save, its save generation are re-checked, so a save a newer one overtook neither
// writes, clears nor reports. Disconnect raises the block before it deletes, and a start that
// finds the block retries the delete instead of restoring. A held token near its end is renewed
// the same way before a read or a check spends it, and the rotated record is saved before the
// renewed token replaces the old.

use super::requests::{fetch_authenticated_user_answered, AuthenticatedUser};
use super::sign_in::{
    commit_if_current, drop_current, refresh_grant, refresh_grant_answered, remaining_secs,
    Session, SessionCell,
};
use super::{desktop_db, GithubFailure, GithubSession, LOGIN_BASE};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::desktop_instance::InstanceOwner;
use crate::diagnostics::event_line;
use crate::jira_credentials::{
    clear_restore_block, delete_verified_in, establish_restore_block, restore_block_present,
    save_verified_in, CredentialIssue, CredentialStore, NativeCredentialStore, MAX_SECRET_BYTES,
};
use crate::sync::lock_field;

// How long a command waits for the secure store before it reports `unconfirmed`.
pub(super) const STORE_WAIT: Duration = Duration::from_secs(10);
// GitHub documents no length for a refresh token; its access tokens are held to the same bound.
const MAX_REFRESH_LEN: usize = 512;
// A held access token with this long or less left is renewed before it is spent.
const RENEW_LEAD_S: u64 = 30 * 60;

// What the page is told about the saved sign-in. Each failure has its own value.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SavedSignIn {
    // The store read back this sign-in's record and the restore block is cleared.
    Remembered,
    // The connection works for this run only: the store refused or garbled the record, or the
    // block could not be established, and any earlier record was retired.
    NotSaved,
    // The store has not answered within STORE_WAIT; its later answer replaces this.
    Unconfirmed,
    #[default]
    None,
    // Disconnect removed the record, verified by readback, and cleared the block.
    Forgotten,
    // The block stands but the record's removal is unconfirmed; each start retries it instead of
    // restoring.
    ForgetPending,
    // Restart protection failed: an earlier record could not be retired, or Disconnect could not
    // raise the block, so a later start may restore the record.
    ForgetFailed,
    // GitHub refused the saved sign-in, so its record was removed.
    Ended,
    // The saved record was corrupt or too large, so it was removed.
    Unreadable,
    // GitHub did not answer usefully; the record is kept for the next start.
    Unchecked,
    // The store could not be read; the record is kept.
    Unavailable,
}

// The one stored field. No Debug: it carries the refresh token.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredGithub {
    version: u8,
    refresh: String,
}

pub(super) fn valid_refresh(refresh: &str) -> bool {
    !refresh.is_empty()
        && refresh.len() <= MAX_REFRESH_LEN
        && refresh.bytes().all(|b| b.is_ascii_graphic())
}

fn encode_record(refresh: &str) -> Vec<u8> {
    serde_json::to_vec(&StoredGithub {
        version: 1,
        refresh: refresh.into(),
    })
    .expect("a record of a number and a string always encodes")
}

fn decode_record(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_SECRET_BYTES {
        return None;
    }
    let record: StoredGithub = serde_json::from_slice(bytes).ok()?;
    (record.version == 1 && valid_refresh(&record.refresh)).then_some(record.refresh)
}

pub(super) struct GithubPersistence {
    pub(super) store: Arc<dyn CredentialStore>,
    pub(super) block_path: PathBuf,
    // Held by every thread that touches the store, so no two store calls overlap.
    pub(super) gate: Mutex<()>,
    pub(super) refresh_base: String,
    pub(super) _owner: Arc<InstanceOwner>,
}

impl GithubSession {
    pub(crate) fn configure_persistence(&self, owner: Arc<InstanceOwner>, block_path: PathBuf) {
        *lock_field(&self.persistence) = Some(Arc::new(GithubPersistence {
            store: Arc::new(NativeCredentialStore::github()),
            block_path,
            gate: Mutex::new(()),
            refresh_base: LOGIN_BASE.into(),
            _owner: owner,
        }));
    }

    // Calls `then` once the startup restore has run, holding the restore, renewal and store gates,
    // with no restore block standing and every save this process dispatched remembered. An unmet
    // requirement releases what was taken, so a queued store worker can run, and retries. None,
    // with `then` never called, when that is not reached within `limit`.
    #[cfg(debug_assertions)]
    pub(crate) async fn with_credential_writes_held<T>(
        &self,
        limit: Duration,
        then: impl FnOnce() -> T,
    ) -> Option<T> {
        let deadline = tokio::time::Instant::now() + limit;
        let persistence = lock_field(&self.persistence).clone();
        loop {
            {
                let restored = tokio::time::timeout_at(deadline, self.restore.lock())
                    .await
                    .ok()?;
                let _renewing = tokio::time::timeout_at(deadline, self.renewal.lock())
                    .await
                    .ok()?;
                if *restored {
                    let gate = match &persistence {
                        None => Some(None),
                        Some(persistence) => match persistence.gate.try_lock() {
                            Ok(gate) => Some(Some(gate)),
                            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                                Some(Some(poisoned.into_inner()))
                            }
                            Err(std::sync::TryLockError::WouldBlock) => None,
                        },
                    };
                    if let Some(_storing) = gate {
                        // A standing block is a save still queued behind the gate or unfinished.
                        let unblocked = persistence.as_ref().is_none_or(|persistence| {
                            matches!(restore_block_present(&persistence.block_path), Ok(false))
                        });
                        let cell = lock_field(&self.cell);
                        if unblocked
                            && (cell.save_generation == 0 || cell.saved == SavedSignIn::Remembered)
                        {
                            return Some(then());
                        }
                    }
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep_until(
                deadline.min(tokio::time::Instant::now() + Duration::from_millis(50)),
            )
            .await;
        }
    }
}

// The store work a command owes once the cell lock is released, fenced by `fence`.
pub(super) struct StoreWrite {
    persistence: Arc<GithubPersistence>,
    fence: StoreFence,
    action: StoreAction,
}

// What a store worker checks before it acts: the epoch it was given and, for a record save, the
// save generation it took, so a save a newer one overtook stands down.
#[derive(Clone, Copy)]
struct StoreFence {
    epoch: u64,
    save: Option<u64>,
}

impl StoreFence {
    fn epoch_only(epoch: u64) -> Self {
        Self { epoch, save: None }
    }

    fn holds(self, cell: &SessionCell) -> bool {
        cell.epoch == self.epoch && self.save.is_none_or(|save| save == cell.save_generation)
    }
}

enum StoreAction {
    Save {
        record: Vec<u8>,
        on_saved: SavedSignIn,
    },
    Delete {
        forgotten: SavedSignIn,
        failed: SavedSignIn,
    },
}

// Install `session` while `mine` is current, and clear what any other login saved in the database at
// `saved_data` in the same hold. A clear that fails is logged and kept for the page, never refusing
// the sign-in: the login each cache names keeps its rows hidden. With persistence configured, the
// block goes up in that hold too, and the store write it guards is returned for the caller to settle.
pub(super) fn install_in(
    cell: &mut SessionCell,
    persistence: Option<Arc<GithubPersistence>>,
    saved_data: Option<&Path>,
    mine: u64,
    session: Session,
) -> Result<Option<StoreWrite>, GithubFailure> {
    let record = encode_record(&session.refresh);
    let login = session.login.clone();
    commit_if_current(cell, mine, session).map_err(|_| GithubFailure::Superseded)?;
    let cleared = saved_data.map_or(Ok(()), |path| desktop_db::clear_others(path, &login));
    cell.saved_data_kept = cleared.is_err();
    if let Err(issue) = cleared {
        let outcome = format!("clear={}", issue.label());
        log::info!("{}", event_line("github saved data", &outcome));
    }
    Ok(persistence.map(|persistence| {
        cell.saved = SavedSignIn::Unconfirmed;
        guarded_save(cell, persistence, record, SavedSignIn::Remembered)
    }))
}

// Called under the cell lock with the sign-in's epoch current; takes the next save generation, so
// an earlier save of this sign-in still in flight stands down. Without the block nothing may be
// written, so any earlier record is retired instead.
fn guarded_save(
    cell: &mut SessionCell,
    persistence: Arc<GithubPersistence>,
    record: Vec<u8>,
    on_saved: SavedSignIn,
) -> StoreWrite {
    cell.save_generation += 1;
    let action = if establish_restore_block(&persistence.block_path).is_ok() {
        StoreAction::Save { record, on_saved }
    } else {
        StoreAction::Delete {
            forgotten: SavedSignIn::NotSaved,
            failed: SavedSignIn::ForgetFailed,
        }
    };
    StoreWrite {
        persistence,
        fence: StoreFence {
            epoch: cell.epoch,
            save: Some(cell.save_generation),
        },
        action,
    }
}

// Run the owed store work and wait for it at most STORE_WAIT; the worker writes its verdict into
// `saved` whenever it finishes, while its fence still holds.
pub(super) async fn settle(state: &GithubSession, write: StoreWrite) {
    let StoreWrite {
        persistence,
        fence,
        action,
    } = write;
    let (name, unlaunched) = match action {
        StoreAction::Save { .. } => ("github-credential-save", SavedSignIn::NotSaved),
        StoreAction::Delete { failed, .. } => ("github-credential-forget", failed),
    };
    let cell = state.cell.clone();
    let done = on_store_thread(name, persistence, move |persistence| {
        action.run(&cell, persistence, fence)
    });
    match done {
        Some(done) => {
            let _ = tokio::time::timeout(STORE_WAIT, done).await;
        }
        None => show_if_current(&state.cell, fence, unlaunched),
    }
}

// Settle the save an approved sign-in owes. A Cancel pressed while it was held moved the epoch on
// by one with the cancel bit set and left both the session and the record the save went on to
// write, so both go and the flow ends as a Cancel before the approval would have. A Disconnect
// has already dropped the session and owns the delete, and a later begin or install has moved the
// epoch further: what they hold is not this flow's to undo.
pub(super) async fn settle_install(
    state: &GithubSession,
    write: StoreWrite,
) -> Result<(), GithubFailure> {
    let (persistence, installed) = (write.persistence.clone(), write.fence.epoch);
    settle(state, write).await;
    let forget = {
        let mut cell = lock_field(&state.cell);
        let cancelled = state.cancel.load(Ordering::SeqCst)
            && cell.epoch == installed + 1
            && cell.current.is_some();
        if !cancelled {
            return Ok(());
        }
        drop_current(&mut cell);
        forget_in(&mut cell, persistence)
    };
    settle(state, forget).await;
    Err(GithubFailure::Cancelled)
}

// Run the owed store work on the calling thread, holding the gate: Disconnect's path, which runs
// off the async runtime and waits for the store.
pub(super) fn settle_blocking(cell: &Mutex<SessionCell>, write: StoreWrite) {
    let _gate = lock_field(&write.persistence.gate);
    write.action.run(cell, &write.persistence, write.fence);
}

impl StoreAction {
    fn run(self, cell: &Mutex<SessionCell>, persistence: &GithubPersistence, fence: StoreFence) {
        match self {
            Self::Save { record, on_saved } => {
                save_worker(cell, persistence, fence, &record, on_saved)
            }
            Self::Delete { forgotten, failed } => {
                delete_worker(cell, persistence, fence, forgotten, failed)
            }
        }
    }
}

// Disconnect's half under the cell lock, in the hold that drops the session: the block goes up
// before the delete, so a record the delete cannot remove is never restored. Returns the delete
// the caller owes once the lock is released.
pub(super) fn forget_in(cell: &mut SessionCell, persistence: Arc<GithubPersistence>) -> StoreWrite {
    let (forgotten, failed) = if establish_restore_block(&persistence.block_path).is_ok() {
        (SavedSignIn::Forgotten, SavedSignIn::ForgetPending)
    } else {
        // Without the block a later start could restore the record, so a verified delete does
        // not lift this.
        (SavedSignIn::ForgetFailed, SavedSignIn::ForgetFailed)
    };
    cell.saved = failed;
    StoreWrite {
        persistence,
        fence: StoreFence::epoch_only(cell.epoch),
        action: StoreAction::Delete { forgotten, failed },
    }
}

// Run `task` on a named thread that holds the gate; None when the thread could not start.
fn on_store_thread<T: Send + 'static>(
    name: &str,
    persistence: Arc<GithubPersistence>,
    task: impl FnOnce(&GithubPersistence) -> T + Send + 'static,
) -> Option<tokio::sync::oneshot::Receiver<T>> {
    let (answer, answered) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let _gate = lock_field(&persistence.gate);
            let _ = answer.send(task(&persistence));
        })
        .ok()?;
    Some(answered)
}

fn save_worker(
    cell: &Mutex<SessionCell>,
    persistence: &GithubPersistence,
    fence: StoreFence,
    record: &[u8],
    on_saved: SavedSignIn,
) {
    let current = || fence.holds(&lock_field(cell));
    match save_verified_in(&*persistence.store, record, current, |readback| {
        decode_record(readback).is_some()
    }) {
        Err(CredentialIssue::Interrupted) => {}
        Ok(()) => {
            let mut cell = lock_field(cell);
            if fence.holds(&cell) {
                cell.saved = if clear_block(&persistence.block_path) {
                    on_saved
                } else {
                    SavedSignIn::NotSaved
                };
            }
        }
        Err(_) => delete_worker(
            cell,
            persistence,
            fence,
            SavedSignIn::NotSaved,
            SavedSignIn::ForgetFailed,
        ),
    }
}

fn delete_worker(
    cell: &Mutex<SessionCell>,
    persistence: &GithubPersistence,
    fence: StoreFence,
    forgotten: SavedSignIn,
    failed: SavedSignIn,
) {
    let current = || fence.holds(&lock_field(cell));
    let result = delete_verified_in(&*persistence.store, current);
    if matches!(result, Err(CredentialIssue::Interrupted)) {
        return;
    }
    let mut cell = lock_field(cell);
    if !fence.holds(&cell) {
        return;
    }
    cell.saved = match result {
        // The store holds nothing, so the block guards nothing; one left standing is harmless.
        Ok(()) => {
            clear_block(&persistence.block_path);
            forgotten
        }
        Err(_) => failed,
    };
}

fn clear_block(path: &Path) -> bool {
    establish_restore_block(path)
        .and_then(|block| clear_restore_block(path, block))
        .is_ok()
}

fn show_if_current(cell: &Mutex<SessionCell>, fence: StoreFence, saved: SavedSignIn) {
    let mut cell = lock_field(cell);
    if fence.holds(&cell) {
        cell.saved = saved;
    }
}

// Remove the saved record, reporting `failed` until the delete is verified and `forgotten` once it
// is: a record left behind is tried again, and removed again, at the next start.
async fn remove_saved(
    state: &GithubSession,
    persistence: Arc<GithubPersistence>,
    mine: u64,
    forgotten: SavedSignIn,
    failed: SavedSignIn,
) {
    let fence = StoreFence::epoch_only(mine);
    show_if_current(&state.cell, fence, failed);
    settle(
        state,
        StoreWrite {
            persistence,
            fence,
            action: StoreAction::Delete { forgotten, failed },
        },
    )
    .await;
}

// Restore the saved sign-in once per process, before the first status read answers. A newer
// sign-in attempt moves the epoch and supersedes it.
pub(super) async fn restore_once(client: &reqwest::Client, api_base: &str, state: &GithubSession) {
    let mut attempted = state.restore.lock().await;
    if *attempted {
        return;
    }
    *attempted = true;
    run_restore(client, api_base, state).await;
}

// Retry a saved sign-in whose last restore could not reach GitHub. Any other state, a restore
// already running included, declines it with no request.
pub(super) async fn retry_restore(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
) -> bool {
    let Ok(attempted) = state.restore.try_lock() else {
        return false;
    };
    if !*attempted {
        return false;
    }
    {
        let mut cell = lock_field(&state.cell);
        let admitted = cell.current.is_none()
            && cell.saved == SavedSignIn::Unchecked
            && cell.restore_unreachable;
        if !admitted {
            return false;
        }
        cell.restore_unreachable = false;
    }
    run_restore(client, api_base, state).await;
    drop(attempted);
    true
}

// No answer at all, or a server error: the failures a retry may repeat. Judged by the status
// received, never by how its body read.
fn connection_failure(status: Option<u16>) -> bool {
    status.is_none_or(|status| status >= 500)
}

// The restore itself, run while the caller holds `state.restore`.
async fn run_restore(client: &reqwest::Client, api_base: &str, state: &GithubSession) {
    let configured = lock_field(&state.persistence).clone();
    let Some(persistence) = configured else {
        return;
    };
    let mine = lock_field(&state.cell).epoch;
    // A standing block is a Disconnect whose delete is unconfirmed (Jira's IncompleteForget), and
    // a block whose state cannot be read counts as standing.
    let loaded = match on_store_thread("github-credential-load", persistence.clone(), |p| {
        if restore_block_present(&p.block_path)? {
            return Err(CredentialIssue::IncompleteForget);
        }
        p.store.load()
    }) {
        Some(answered) => answered.await.unwrap_or(Err(CredentialIssue::Unavailable)),
        None => Err(CredentialIssue::Unavailable),
    };
    // A record the store itself rejects (Jira's Corrupt and TooLarge) is as unreadable as one
    // that fails to decode.
    let refresh = match loaded {
        Ok(Some(record)) => decode_record(&record),
        Ok(None) => return,
        Err(CredentialIssue::IncompleteForget) => {
            return remove_saved(
                state,
                persistence,
                mine,
                SavedSignIn::Forgotten,
                SavedSignIn::ForgetPending,
            )
            .await
        }
        Err(CredentialIssue::Corrupt | CredentialIssue::TooLarge) => None,
        Err(_) => {
            let fence = StoreFence::epoch_only(mine);
            return show_if_current(&state.cell, fence, SavedSignIn::Unavailable);
        }
    };
    let Some(refresh) = refresh else {
        let unreadable = SavedSignIn::Unreadable;
        return remove_saved(state, persistence, mine, unreadable, unreadable).await;
    };
    let (answered, grant) =
        refresh_grant_answered(client, &persistence.refresh_base, &refresh).await;
    let (token, expires_in, refresh) = match grant {
        Ok(grant) => grant,
        Err(GithubFailure::AuthExpired) => {
            let ended = SavedSignIn::Ended;
            return remove_saved(state, persistence, mine, ended, ended).await;
        }
        Err(_) => {
            {
                let mut cell = lock_field(&state.cell);
                if cell.epoch == mine {
                    cell.restore_unreachable = connection_failure(answered);
                }
            }
            let fence = StoreFence::epoch_only(mine);
            return show_if_current(&state.cell, fence, SavedSignIn::Unchecked);
        }
    };
    let (answered, user) = fetch_authenticated_user_answered(client, api_base, &token).await;
    let write = match user {
        Err(GithubFailure::AuthRevoked) => {
            let ended = SavedSignIn::Ended;
            return remove_saved(state, persistence, mine, ended, ended).await;
        }
        // GitHub spent the saved refresh token on the rotation, so the new one is kept even
        // though the sign-in could not be confirmed.
        Err(_) => {
            let mut cell = lock_field(&state.cell);
            if cell.epoch != mine {
                return;
            }
            cell.saved = SavedSignIn::Unchecked;
            cell.restore_unreachable = connection_failure(answered);
            guarded_save(
                &mut cell,
                persistence,
                encode_record(&refresh),
                SavedSignIn::Unchecked,
            )
        }
        Ok(AuthenticatedUser { login, user_id }) => {
            let session = Session {
                token,
                login,
                user_id,
                expires_at: SystemTime::now() + Duration::from_secs(expires_in),
                refresh,
            };
            match install_in(
                &mut lock_field(&state.cell),
                Some(persistence),
                state.saved_data.get().map(PathBuf::as_path),
                mine,
                session,
            ) {
                Ok(Some(write)) => write,
                _ => return,
            }
        }
    };
    settle(state, write).await;
}

// Renew the held token before a read spends it, when RENEW_LEAD_S or less is left. A token with
// longer left proceeds without the renewal gate; one that is due waits for it, so concurrent reads
// renew once and the later ones find the renewed token.
pub(super) async fn renew_if_due(
    client: &reqwest::Client,
    state: &GithubSession,
) -> Result<(), GithubFailure> {
    let due = lock_field(&state.cell)
        .current
        .as_ref()
        .is_some_and(|s| remaining_secs(s.expires_at) <= RENEW_LEAD_S);
    if !due {
        return Ok(());
    }
    let renewal = state.renewal.lock().await;
    renew_held(client, state, &renewal).await
}

// The renewal, run while the caller holds the renewal gate. Without the secure store nothing is
// renewed and a lapsed token is dropped. GitHub refusing the refresh token ends the sign-in and
// removes its record; any other failure keeps both, and the read goes on while the old token lives.
pub(super) async fn renew_held(
    client: &reqwest::Client,
    state: &GithubSession,
    _renewal: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), GithubFailure> {
    let configured = lock_field(&state.persistence).clone();
    let (persistence, refresh, mine, spent) = {
        let mut cell = lock_field(&state.cell);
        let Some(s) = cell.current.as_ref() else {
            return Ok(());
        };
        let left = remaining_secs(s.expires_at);
        if left > RENEW_LEAD_S {
            return Ok(());
        }
        let (refresh, spent) = (s.refresh.clone(), s.token.clone());
        match configured {
            Some(persistence) => {
                // GitHub can stop honouring the held token as soon as it processes the refresh,
                // before its grant arrives, and the renewed pair then waits for its record to be
                // saved: from the request until the swap, a refusal of the held token is no
                // verdict on the sign-in.
                cell.renewed_away = Some(spent.clone());
                (persistence, refresh, cell.epoch, spent)
            }
            None if left == 0 => {
                drop_current(&mut cell);
                return Err(GithubFailure::AuthExpired);
            }
            None => return Ok(()),
        }
    };
    let (token, expires_in, refresh) =
        match refresh_grant(client, &persistence.refresh_base, &refresh).await {
            Ok(grant) => grant,
            Err(GithubFailure::AuthExpired) => {
                let ended = {
                    let mut cell = lock_field(&state.cell);
                    lift_renewal_fence(&mut cell, &spent);
                    if cell.epoch != mine {
                        return Err(GithubFailure::Superseded);
                    }
                    drop_current(&mut cell);
                    cell.epoch
                };
                remove_saved(
                    state,
                    persistence,
                    ended,
                    SavedSignIn::Ended,
                    SavedSignIn::Ended,
                )
                .await;
                return Err(GithubFailure::AuthExpired);
            }
            Err(failure) => {
                let live = {
                    let mut cell = lock_field(&state.cell);
                    lift_renewal_fence(&mut cell, &spent);
                    cell.current
                        .as_ref()
                        .is_some_and(|s| remaining_secs(s.expires_at) > 0)
                };
                return if live { Ok(()) } else { Err(failure) };
            }
        };
    let write = {
        let mut cell = lock_field(&state.cell);
        if cell.epoch != mine {
            lift_renewal_fence(&mut cell, &spent);
            return Err(GithubFailure::Superseded);
        }
        cell.saved = SavedSignIn::Unconfirmed;
        guarded_save(
            &mut cell,
            persistence,
            encode_record(&refresh),
            SavedSignIn::Remembered,
        )
    };
    settle(state, write).await;
    // The renewed pair replaces the spent one in place, under the same epoch, so what a read left
    // owed for the merged and CI reads, which the epoch fences, survives the renewal.
    let cell = &mut *lock_field(&state.cell);
    lift_renewal_fence(cell, &spent);
    match cell.current.as_mut() {
        Some(s) if cell.epoch == mine => {
            s.token = token;
            s.refresh = refresh;
            s.expires_at = SystemTime::now() + Duration::from_secs(expires_in);
            Ok(())
        }
        _ => Err(GithubFailure::Superseded),
    }
}

// A renewal lifts only the fence it raised, so a newer sign-in's state is never touched.
fn lift_renewal_fence(cell: &mut SessionCell, spent: &str) {
    if cell.renewed_away.as_deref() == Some(spent) {
        cell.renewed_away = None;
    }
}

#[cfg(test)]
mod tests;
