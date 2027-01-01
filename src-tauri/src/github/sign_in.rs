use super::desktop_db::{self, SavedIssue};
use super::failure::DeviceFlowConfigReason;
use super::project::cancel_project_pull;
use super::requests::{
    fetch_authenticated_user, post_login_form, post_login_form_answered, AuthenticatedUser,
};
use super::saved_sign_in::{
    forget_in, install_in, renew_held, settle_blocking, settle_install, valid_refresh, SavedSignIn,
    StoreWrite,
};
use super::{cache, saved_file, str_field, u64_field, usage_list, GithubFailure, GithubSession};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use serde_json::Value;

pub(super) use crate::auth_epoch::commit_if_current;
use crate::auth_epoch::EpochCell;
use crate::sync::lock_field;
use crate::time::cancellable_sleep;

// The registered "Flowgauge Desktop" GitHub App's Client ID (public; see the module comment in
// github.rs and docs/ADMIN.md). A test refuses a placeholder so the binary cannot ship a Connect
// button that can only ever fail.
const CLIENT_ID: &str = "Iv23liS9RWMd0knTIOx1";
// The device flow's two paths on LOGIN_BASE, and the grant type its token poll sends. A refresh
// posts to the same token path.
const DEVICE_CODE_PATH: &str = "/login/device/code";
const ACCESS_TOKEN_PATH: &str = "/login/oauth/access_token";
const GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";
// Bounds on what the device-code response may ask of us: GitHub sends interval 5 and expires_in
// 900; a response outside these is malformed and refused before it can park a runaway poll.
const MAX_CODE_LIFETIME_S: u64 = 3600;
// `slow_down` without an interval hint means "add five seconds" (GitHub's documented rule).
const SLOW_DOWN_STEP_S: u64 = 5;
// The longest initial poll interval a device-code response may carry (GitHub sends 5).
const MAX_POLL_INTERVAL_S: u64 = 60;
// The card promises an 8-hour token; a longer `expires_in` is held no longer than that (and a
// hostile one cannot overflow the deadline arithmetic).
const MAX_TOKEN_LIFETIME_S: u64 = 8 * 3600;

// The connected credential. No Debug, on purpose (the Session rule in jira/session.rs): a derived Debug
// would print the token the moment anything `{:?}`-formats the session. `refresh` is the refresh
// token GitHub issued beside it, the one value the secure store keeps. `expires_at` is on the wall
// clock, because a monotonic clock does not count the time a machine sleeps.
pub(super) struct Session {
    pub(super) token: String,
    pub(super) login: String,
    pub(super) user_id: Option<String>,
    pub(super) expires_at: SystemTime,
    pub(super) refresh: String,
}

// The session slot plus the auth epoch behind ONE Mutex, the jira/session.rs shape: begin stamps the
// epoch it started under, an install or a disconnect bumps it, and a wait commits only while its
// stamp is still current, so a stale in-flight wait can never install after a disconnect. `saved`
// is what the page is told about the saved sign-in; a store worker writes it only while the epoch
// it was given and, for a record save, its save generation are current.
#[derive(Default)]
pub(super) struct SessionCell {
    pub(super) current: Option<Session>,
    pub(super) epoch: u64,
    pub(super) saved: SavedSignIn,
    // The number of the newest record save of this sign-in, taken in the hold that raises the
    // block.
    pub(super) save_generation: u64,
    // The access token a renewal is replacing, from its refresh request until the renewed pair,
    // which waits for its record to be saved, is swapped in. GitHub may no longer honour it, so a
    // refusal of it is no verdict on the sign-in.
    pub(super) renewed_away: Option<String>,
    // Whether the last restore failed without GitHub answering it, or on a server error: the one
    // failure a retry may repeat.
    pub(super) restore_unreachable: bool,
    // Whether the last install could not clear what another login may have saved on this device. Only
    // an install writes it, so every read until the next one reports the same.
    pub(super) saved_data_kept: bool,
}

impl EpochCell for SessionCell {
    type Session = Session;
    fn slot_and_epoch(&mut self) -> (&mut Option<Session>, &mut u64) {
        (&mut self.current, &mut self.epoch)
    }
}

// The parked half of a device flow between begin and wait. No Debug: device_code is a secret.
pub(super) struct PendingDevice {
    device_code: String,
    interval: u64,
    deadline: Instant,
    epoch: u64,
}

// What begin hands the page: the code to type, where to type it, how long it lasts, and whether
// this process managed to open the browser (when not, the page shows the address instead).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBegin {
    pub(super) user_code: String,
    verification_uri: String,
    pub(super) expires_in: u64,
    pub(super) interval: u64,
    pub(super) browser_opened: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected {
    pub(super) login: String,
    user_id: Option<String>,
    pub(super) saved: SavedSignIn,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    saved_data_kept: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    connected: bool,
    login: Option<String>,
    user_id: Option<String>,
    pub(super) saved: SavedSignIn,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    saved_data_kept: bool,
}

// The parsed device-code response, bounds applied.
struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}

// One poll of the token endpoint, classified. Pure so the error table is unit-tested.
// Debug only for the tests' assert_eq!: the Token arm carries the bearer token, and a release
// binary has no way to format it (the Session rule above).
#[cfg_attr(test, derive(Debug, PartialEq))]
enum Poll {
    Pending,
    SlowDown(Option<u64>),
    Token {
        token: String,
        expires_in: u64,
        refresh: String,
    },
    Error(GithubFailure),
}

// Every string here is external input: the codes are opaque ASCII, and the verification address
// must be on github.com before the opener is handed it (a response cannot steer the browser
// elsewhere). The authority of an https URL ends at the first slash after the scheme, so the
// prefix check pins the host, not merely a substring.
fn parse_device_code(body: &Value) -> Result<DeviceCode, GithubFailure> {
    let device_code = str_field(body, "device_code").ok_or(GithubFailure::BadJson)?;
    let user_code = str_field(body, "user_code").ok_or(GithubFailure::BadJson)?;
    let verification_uri = str_field(body, "verification_uri").ok_or(GithubFailure::BadJson)?;
    let expires_in = u64_field(body, "expires_in").ok_or(GithubFailure::BadJson)?;
    let interval = u64_field(body, "interval").ok_or(GithubFailure::BadJson)?;
    let ascii_token = |s: &str| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    if !ascii_token(device_code)
        || !ascii_token(user_code)
        || !verification_uri.starts_with("https://github.com/")
        || verification_uri.len() > 256
        || !(1..=MAX_CODE_LIFETIME_S).contains(&expires_in)
        || !(1..=MAX_POLL_INTERVAL_S).contains(&interval)
    {
        return Err(GithubFailure::BadJson);
    }
    Ok(DeviceCode {
        device_code: device_code.to_string(),
        user_code: user_code.to_string(),
        verification_uri: verification_uri.to_string(),
        expires_in,
        interval,
    })
}

// GitHub answers every poll with 200 and either a token or an `error` naming why not; the
// documented table is mapped one kind each. Anything else, including a non-200, is a malformed
// answer from the token endpoint rather than a state of the flow.
fn classify_token_response(status: u16, body: &Value) -> Poll {
    if let Some(error) = str_field(body, "error") {
        return match error {
            "authorization_pending" => Poll::Pending,
            "slow_down" => Poll::SlowDown(u64_field(body, "interval")),
            "expired_token" | "token_expired" => Poll::Error(GithubFailure::ExpiredCode),
            "access_denied" => Poll::Error(GithubFailure::AccessDenied),
            // A refresh token GitHub no longer honours: the saved sign-in has ended.
            "bad_refresh_token" => Poll::Error(GithubFailure::AuthExpired),
            "device_flow_disabled" => {
                device_flow_config(DeviceFlowConfigReason::DeviceFlowDisabled)
            }
            "incorrect_client_credentials" => {
                device_flow_config(DeviceFlowConfigReason::IncorrectClientCredentials)
            }
            "incorrect_device_code" => {
                device_flow_config(DeviceFlowConfigReason::IncorrectDeviceCode)
            }
            "unsupported_grant_type" => {
                device_flow_config(DeviceFlowConfigReason::UnsupportedGrantType)
            }
            _ => Poll::Error(GithubFailure::BadJson),
        };
    }
    if status != 200 {
        return Poll::Error(GithubFailure::HttpStatus { status });
    }
    let Some(token) = str_field(body, "access_token") else {
        return Poll::Error(GithubFailure::BadJson);
    };
    if token.is_empty() || token.len() > 512 || !token.is_ascii() {
        return Poll::Error(GithubFailure::BadJson);
    }
    if !str_field(body, "token_type").is_some_and(|t| t.eq_ignore_ascii_case("bearer")) {
        return Poll::Error(GithubFailure::BadJson);
    }
    // The card promises an 8-hour token that expires loudly. A token with no expiry means the
    // app was registered with expiring tokens off: refuse it rather than hold a permanent one.
    let Some(expires_in) = u64_field(body, "expires_in").filter(|s| *s > 0) else {
        return device_flow_config(DeviceFlowConfigReason::NonExpiringToken);
    };
    // Expiring tokens always come with a refresh token; one missing is a malformed answer.
    let Some(refresh) = str_field(body, "refresh_token").filter(|r| valid_refresh(r)) else {
        return Poll::Error(GithubFailure::BadJson);
    };
    Poll::Token {
        token: token.to_string(),
        expires_in: expires_in.min(MAX_TOKEN_LIFETIME_S),
        refresh: refresh.to_string(),
    }
}

// Trade a refresh token for a new access token and refresh token. A device-flow app sends no
// client secret here either; GitHub spends `refresh` on the trade.
pub(super) async fn refresh_grant(
    client: &reqwest::Client,
    login_base: &str,
    refresh: &str,
) -> Result<(String, u64, String), GithubFailure> {
    refresh_grant_answered(client, login_base, refresh).await.1
}

// The refresh beside the status GitHub sent, None only when the request got no answer.
pub(super) async fn refresh_grant_answered(
    client: &reqwest::Client,
    login_base: &str,
    refresh: &str,
) -> (Option<u16>, Result<(String, u64, String), GithubFailure>) {
    let (answered, result) = post_login_form_answered(
        client,
        login_base,
        ACCESS_TOKEN_PATH,
        &[
            ("client_id", CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh),
        ],
    )
    .await;
    let grant = result.and_then(
        |(status, body)| match classify_token_response(status, &body) {
            Poll::Token {
                token,
                expires_in,
                refresh,
            } => Ok((token, expires_in, refresh)),
            Poll::Error(failure) => Err(failure),
            // A device-flow poll state is not an answer to a refresh.
            Poll::Pending | Poll::SlowDown(_) => Err(GithubFailure::BadJson),
        },
    );
    (answered, grant)
}

fn device_flow_config(reason: DeviceFlowConfigReason) -> Poll {
    Poll::Error(GithubFailure::DeviceFlowConfig { reason })
}

// After `slow_down`, poll no sooner than GitHub's hint, or five seconds later than before when
// it gives none, and never sooner than before. Bounded by the longest code lifetime, so a hostile
// hint cannot park the flow past its own deadline while an honest one is always honoured.
fn next_interval(current: u64, hint: Option<u64>) -> u64 {
    hint.unwrap_or(current + SLOW_DOWN_STEP_S)
        .max(current)
        .min(MAX_CODE_LIFETIME_S)
}

pub(super) async fn device_begin_impl(
    client: &reqwest::Client,
    login_base: &str,
    state: &GithubSession,
    open: impl FnOnce(&str) -> bool,
) -> Result<DeviceBegin, GithubFailure> {
    // A fresh begin abandons any parked flow and un-cancels, so the wait that follows is the
    // one this begin parked. Its epoch is taken BEFORE the request: two overlapping begins then
    // race by epoch, and the older answer, arriving last, cannot replace the newer flow.
    *lock_field(&state.pending) = None;
    state.cancel.store(false, Ordering::SeqCst);
    let epoch = {
        let mut g = lock_field(&state.cell);
        g.epoch += 1;
        g.epoch
    };
    let (status, body) = post_login_form(
        client,
        login_base,
        DEVICE_CODE_PATH,
        &[("client_id", CLIENT_ID)],
    )
    .await?;
    if status != 200 {
        return Err(GithubFailure::HttpStatus { status });
    }
    let code = parse_device_code(&body)?;
    park_if_current(
        state,
        PendingDevice {
            device_code: code.device_code,
            interval: code.interval,
            deadline: Instant::now() + Duration::from_secs(code.expires_in),
            epoch,
        },
    )?;
    // The browser is a convenience: when it cannot be opened the page shows the address and the
    // parked flow still completes once the user gets there by hand.
    let browser_opened = open(&code.verification_uri);
    Ok(DeviceBegin {
        user_code: code.user_code,
        verification_uri: code.verification_uri,
        expires_in: code.expires_in,
        interval: code.interval,
        browser_opened,
    })
}

// Park a device flow only while the epoch it was stamped with is still the current one; a
// disconnect, a cancel or a newer begin in the meantime has already moved on.
fn park_if_current(state: &GithubSession, pending: PendingDevice) -> Result<(), GithubFailure> {
    let cell = lock_field(&state.cell);
    if cell.epoch != pending.epoch {
        return Err(GithubFailure::Superseded);
    }
    *lock_field(&state.pending) = Some(pending);
    Ok(())
}

// The install at the end of a wait: refused when the user cancelled while the token request or
// the who-am-i read was in flight (the cancel bit is only polled during sleeps), and refused by
// the epoch fence when a disconnect or newer begin happened meanwhile. Returns the save it owes.
fn install_if_current(
    state: &GithubSession,
    mine: u64,
    session: Session,
) -> Result<Option<StoreWrite>, GithubFailure> {
    let persistence = lock_field(&state.persistence).clone();
    let mut cell = lock_field(&state.cell);
    if state.cancel.load(Ordering::SeqCst) {
        return Err(GithubFailure::Cancelled);
    }
    let saved_data = state.saved_data.get().map(PathBuf::as_path);
    install_in(&mut cell, persistence, saved_data, mine, session)
}

// The device wait's time source, so its pacing and deadline are testable without real time.
pub(super) trait PollClock {
    fn now(&self) -> Instant;
    async fn sleep(&self, dur: Duration, cancel: &AtomicBool) -> Result<(), GithubFailure>;
}

pub(super) struct WallClock;

impl PollClock for WallClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    async fn sleep(&self, dur: Duration, cancel: &AtomicBool) -> Result<(), GithubFailure> {
        cancellable_sleep(dur, cancel)
            .await
            .map_err(|_| GithubFailure::Cancelled)
    }
}

pub(super) async fn device_wait_impl(
    client: &reqwest::Client,
    login_base: &str,
    api_base: &str,
    state: &GithubSession,
    clock: &impl PollClock,
) -> Result<Connected, GithubFailure> {
    // Fail closed: a wait with nothing parked has nothing to poll for.
    let pending = lock_field(&state.pending)
        .take()
        .ok_or(GithubFailure::NoPending)?;
    let mut interval = pending.interval;
    loop {
        // The sleep never outlasts the code: a slowed interval ends at the deadline, and a code
        // that lapsed during the sleep is reported without one more request.
        let left = pending.deadline.saturating_duration_since(clock.now());
        if left.is_zero() {
            return Err(GithubFailure::ExpiredCode);
        }
        clock
            .sleep(Duration::from_secs(interval).min(left), &state.cancel)
            .await?;
        if clock.now() >= pending.deadline {
            return Err(GithubFailure::ExpiredCode);
        }
        let (status, body) = post_login_form(
            client,
            login_base,
            ACCESS_TOKEN_PATH,
            &[
                ("client_id", CLIENT_ID),
                ("device_code", pending.device_code.as_str()),
                ("grant_type", GRANT_TYPE),
            ],
        )
        .await?;
        match classify_token_response(status, &body) {
            Poll::Pending => {}
            Poll::SlowDown(hint) => interval = next_interval(interval, hint),
            Poll::Error(failure) => return Err(failure),
            Poll::Token {
                token,
                expires_in,
                refresh,
            } => {
                let AuthenticatedUser { login, user_id } =
                    fetch_authenticated_user(client, api_base, &token).await?;
                let session = Session {
                    token,
                    login: login.clone(),
                    user_id: user_id.clone(),
                    expires_at: SystemTime::now() + Duration::from_secs(expires_in),
                    refresh,
                };
                if let Some(write) = install_if_current(state, pending.epoch, session)? {
                    settle_install(state, write).await?;
                }
                let cell = lock_field(&state.cell);
                return Ok(Connected {
                    login,
                    user_id,
                    saved: cell.saved,
                    saved_data_kept: cell.saved_data_kept,
                });
            }
        }
    }
}

pub(super) fn remaining_secs(expires_at: SystemTime) -> u64 {
    expires_at
        .duration_since(SystemTime::now())
        .map_or(0, |left| left.as_secs())
}

// The held sign-in as the page sees it. A lapsed token is kept: the next read or check renews it.
pub(super) fn session_status_impl(state: &GithubSession) -> SessionStatus {
    let g = lock_field(&state.cell);
    SessionStatus {
        connected: g.current.is_some(),
        login: g.current.as_ref().map(|s| s.login.clone()),
        user_id: g.current.as_ref().and_then(|s| s.user_id.clone()),
        saved: g.saved,
        saved_data_kept: g.saved_data_kept,
    }
}

// Re-validate the held token against GitHub: the page's "Check sign-in". A token near its end is
// renewed first, and the renewal gate is held across the who-am-i read so no renewal spends the
// token while GitHub judges it. A dead token is dropped here so the next status read agrees with
// what GitHub said.
pub(super) async fn check_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
) -> Result<Connected, GithubFailure> {
    let renewal = state.renewal.lock().await;
    renew_held(client, state, &renewal).await?;
    let (token, _, epoch) = take_credential(state)?;
    let outcome = fetch_authenticated_user(client, api_base, &token).await;
    settle_check(state, epoch, outcome)
}

// The credential a command is about to spend and the login it was issued to, with the epoch it is
// current under, in one hold of the lock. Expiry is not judged here: the renewal step before a
// read and the read's guard own it.
pub(super) fn take_credential(
    state: &GithubSession,
) -> Result<(String, String, u64), GithubFailure> {
    credential_in(&mut lock_field(&state.cell))
}

// take_credential on a lock the caller already holds, for a command that must read the credential
// and something else under that one hold.
pub(super) fn credential_in(
    cell: &mut SessionCell,
) -> Result<(String, String, u64), GithubFailure> {
    let s = cell.current.as_ref().ok_or(GithubFailure::NotConnected)?;
    Ok((s.token.clone(), s.login.clone(), cell.epoch))
}

// Check the epoch and update the account ID or drop a revoked credential under the same lock,
// so a reply cannot validate or change a session that was replaced while GitHub was answering.
fn settle_check(
    state: &GithubSession,
    epoch: u64,
    outcome: Result<AuthenticatedUser, GithubFailure>,
) -> Result<Connected, GithubFailure> {
    let mut g = lock_field(&state.cell);
    if g.epoch != epoch {
        return Err(GithubFailure::NotConnected);
    }
    match outcome {
        Ok(AuthenticatedUser { login, user_id }) => {
            let session = g.current.as_mut().ok_or(GithubFailure::NotConnected)?;
            // A token that lapsed while GitHub was answering stays for the next renewal.
            if remaining_secs(session.expires_at) == 0 {
                return Err(GithubFailure::AuthLapsed);
            }
            session.user_id = user_id.clone();
            Ok(Connected {
                login,
                user_id,
                saved: g.saved,
                // A check installs nothing, so it has no clear to report.
                saved_data_kept: false,
            })
        }
        Err(failure) => {
            if failure == GithubFailure::AuthRevoked {
                drop_current(&mut g);
            }
            Err(failure)
        }
    }
}

// Dropping a credential moves the epoch on, so every in-flight command that captured the old one
// is refused at its fence.
pub(super) fn drop_current(cell: &mut SessionCell) {
    cell.current = None;
    cell.epoch += 1;
}

// Cancel sets the bit the sleeps poll and moves the epoch on, so a wait past its sleeps cannot
// install either. Only the first Cancel of a flow moves it: an approved save settles a Cancel by
// finding the epoch exactly one past its install.
pub(super) fn cancel_impl(state: &GithubSession) {
    if !state.cancel.swap(true, Ordering::SeqCst) {
        lock_field(&state.cell).epoch += 1;
    }
}

// The saved CI verdicts, the saved Usage pull request list and the owed pull requests go with the
// credential, removed under the lock the fence on their writes holds, so a read settling now either
// wrote before this or writes nothing. The files an earlier version kept the two in and their rows
// in the database are always all attempted. It returns what it could not remove, which Disconnect
// logs and the page reports. With persistence configured the saved sign-in goes too: the
// restore block goes up in the same hold, and the verified delete runs here, on the caller's
// thread, once everything else is cancelled; `saved` reports how far it got.
pub(super) fn disconnect_impl(state: &GithubSession, data_dir: Option<&Path>) -> Vec<&'static str> {
    let persistence = lock_field(&state.persistence).clone();
    let (cache_removed, list_removed, cleared, forget) = {
        let mut cell = lock_field(&state.cell);
        drop_current(&mut cell);
        let forget = persistence.map(|persistence| forget_in(&mut cell, persistence));
        *lock_field(&state.ci_pending) = None;
        *lock_field(&state.repository_merged_pending) = None;
        *lock_field(&state.repository_ci_pending) = None;
        *lock_field(&state.project_merged_pending) = None;
        *lock_field(&state.project_ci_pending) = None;
        *lock_field(&state.project_engineering_pending) = None;
        let (cache_removed, list_removed, cleared) = data_dir.map_or((true, true, Ok(())), |dir| {
            (
                saved_file::remove_with_temp(&dir.join(cache::LEGACY_CI_CACHE_FILE)),
                saved_file::remove_with_temp(&dir.join(usage_list::LEGACY_USAGE_LIST_FILE)),
                desktop_db::clear_all(&dir.join(desktop_db::DB_FILE)),
            )
        });
        (cache_removed, list_removed, cleared, forget)
    };
    *lock_field(&state.pending) = None;
    state.cancel.store(true, Ordering::SeqCst);
    cancel_project_pull(state);
    if let Some(forget) = forget {
        settle_blocking(&state.cell, forget);
    }
    let mut unremoved = Vec::new();
    if !cache_removed {
        unremoved.push("ci_cache");
    }
    if !list_removed {
        unremoved.push("usage_list");
    }
    match cleared {
        Ok(()) => {}
        Err(SavedIssue::Busy) => unremoved.push("database_busy"),
        Err(_) => unremoved.push("database_unreadable"),
    }
    unremoved
}

#[cfg(test)]
mod tests;
