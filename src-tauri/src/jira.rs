// Flowgauge desktop — live-connect native commands.
//
// This is a THIN transport: it authenticates (HTTP Basic, email + API token),
// pages the read-only REST API with pacing + 429 backoff, and returns each issue's
// current `flagged` bool plus its RAW (status + flag) changelog histories. ALL
// reshaping/metric logic lives in the CI-tested JS (01-live-connect.js); keeping
// Rust thin minimises what only manual smoke can catch.
//
// SECURITY (living authorities: docs/ARCHITECTURE.md, docs/desktop-shell.md, and
// docs/ARCHITECTURE.md and docs/SPEC-jira-data-capture.md):
//   * The Basic token is entered in page JavaScript, passed once through jira_connect, then the
//     form is cleared. It is never copied to app state, localStorage, or logs. Rust holds the
//     active credential in process memory and saves a verified Basic record in the native secure
//     credential store when available. A zero-byte restore block contains no secret and prevents
//     stale restore during incomplete replacement or deletion. jira_disconnect clears memory
//     immediately and verifies native deletion asynchronously. A Connect with Jira sign-in saves
//     its refresh token, cloudid and site as a verified record in that same store entry; the
//     current access and rotating refresh tokens stay in Rust process memory during the session
//     (and while a site choice is parked). No credential-bearing struct here
//     derives Debug.
//   * Host is hard-validated to ^[a-z0-9-]+\.atlassian\.net$ (SSRF / scope guard)
//     so the Basic credential can only ever be sent to a real Jira tenant.
//   * Redirects are DISABLED so a 3xx can't replay the Basic header cross-origin.
//   * Read-only: the only requests are GETs to /myself, /search/jql, /changelog,
//     /agile/1.0/board, /agile/1.0/board/{id}/configuration, /project/{key}/statuses, /field.
//   * Error strings carry a status code + endpoint label only — never request or
//     response bodies, never headers, never the token.

mod cache;
mod changelog;
pub(crate) mod discovery;
pub(crate) mod failure;
mod listing;
pub(crate) mod oauth;
pub(crate) mod pull;
mod renewal;
pub(crate) mod session;
#[cfg(test)]
mod test_support;
mod transport;
mod validate;

pub(crate) use validate::{valid_cloudid, valid_site};

use cache::ChangelogCache;
#[cfg(test)]
use failure::JiraFailure;
use oauth::PendingOAuth;
use session::SessionCell;

use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use crate::jira_credentials::{JiraPersistence, NativeCredentialStore};
use crate::sync::lock_field;

#[cfg(test)]
type MyselfForTest =
    dyn Fn(&str, &str, &str) -> Result<session::JiraAccount, JiraFailure> + Send + Sync;

#[derive(Default)]
pub struct JiraSession {
    session: std::sync::Arc<Mutex<SessionCell>>,
    persistence: Mutex<Option<std::sync::Arc<JiraPersistence>>>,
    #[cfg(test)]
    myself_for_test: Mutex<Option<std::sync::Arc<MyselfForTest>>>,
    // Loopback origin for tests that exercise the relay and Atlassian's OAuth endpoints.
    #[cfg(test)]
    oauth_origin_for_test: Mutex<Option<String>>,
    // Cooperative-cancel bit for an in-flight jira_fetch. Reset to false at the start
    // of each fetch, flipped true by jira_cancel; the fetch loops poll it and return
    // JiraFailure::Cancelled. An AtomicBool (not a Mutex) so no guard is ever held across an
    // .await point. Dropping the JS invoke promise does NOT abort the Rust task — this
    // explicit signal is the only way to stop a multi-minute pull.
    cancel: AtomicBool,
    // Cooperative-cancel bit for a pending OAuth sign-in, separate from the fetch bit above. Reset to
    // false when a jira_oauth_begin claims its attempt, set by jira_oauth_cancel under the
    // oauth_attempt lock; the loopback listen polls it and bails with Err(Cancelled), releasing the
    // port. An Arc because the listen runs in a spawn_blocking closure that must own ('static) its
    // handle to the bit.
    oauth_cancel: std::sync::Arc<AtomicBool>,
    // Owns a browser sign-in's window before its epoch stamp: a begin reads it at its start and claims
    // it once the port is bound and the browser opened; a Cancel, a Disconnect, an email-and-token
    // connect or another claim moves it, so the overtaken sign-in stops before installing anything.
    oauth_attempt: Mutex<u64>,
    // Parked state of a MULTI-site OAuth login, between jira_oauth_begin (which returns the site
    // choices) and jira_oauth_select_site (which pins one BY INDEX). Holds the bearer token + the
    // validated candidate array Rust reads the cloudid from BY POSITION — the webview never sees a
    // cloudid, so a cross-tenant mis-pin is structurally impossible. Cleared at the top of
    // begin (a stale/abandoned prior flow) and consumed when a select pins its site.
    pending_oauth: Mutex<Option<PendingOAuth>>,
    // The previous pull's canonical changelogs, so an issue that hasn't changed since then isn't
    // re-fetched. SESSION-SCOPED, IN PROCESS MEMORY ONLY: nothing here is serialized to disk,
    // a keychain, or a log — the product's custody model is "issue data lives only in the page and
    // this process for the active run", and a silent at-rest copy would break that. It dies with
    // the process and is cleared outright by jira_disconnect.
    changelog_cache: Mutex<Option<ChangelogCache>>,
    // The auth epoch an unexplained parity mismatch judged (see the probe's fallback in
    // run_pull), or a bulk drain's omission proof did (see BULK_OMITS_MOVED and the fallback arm),
    // or None if neither has. STICKY for that epoch: without it the mismatch fallback
    // is per-pull, so the next pull bulk-fetches, probes and alarms again and a broken tenant pays
    // bulk + probe + a full per-issue re-pull EVERY pull — strictly worse than the pre-bulk
    // baseline, which stickiness makes the exact degraded floor. It disables BULK, not merely the
    // fieldIds filter: an unexplained mismatch does not localise the fault (a tenant-specific
    // pagination or shape defect produces identical evidence), so continuing to serve from the
    // still-suspect endpoint would need its own second probe. EPOCH-SCOPED, not process-scoped, for
    // the reason CacheFingerprint carries the epoch: jira_connect_impl and
    // jira_oauth_select_site_impl replace the session WITHOUT routing through jira_disconnect, so a
    // process-lifetime bit would hold a healthy tenant at the baseline because a previous one
    // misbehaved. See bulk_disabled_for — the one seam that reads it. In-memory only, never
    // persisted.
    bulk_disabled_epoch: Mutex<Option<u64>>,
}

impl JiraSession {
    pub(crate) fn configure_persistence(
        &self,
        owner: std::sync::Arc<crate::desktop_instance::InstanceOwner>,
        block_path: std::path::PathBuf,
    ) {
        let scope = env!("FLOWGAUGE_JIRA_BUILT_CREDENTIAL_SCOPE");
        let block_path = if scope.is_empty() {
            block_path
        } else {
            let mut scoped_path = block_path.into_os_string();
            scoped_path.push(".");
            scoped_path.push(scope);
            std::path::PathBuf::from(scoped_path)
        };
        *lock_field(&self.persistence) = Some(std::sync::Arc::new(JiraPersistence {
            store: std::sync::Arc::new(NativeCredentialStore::production()),
            block_path,
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: owner,
        }));
    }

    // Runs `then` once the startup restore has finished, no save is owed, a current sign-in's
    // credentials are remembered, and the renewal and store gates are held in a renewal's order, so
    // no renewal or credential save runs or starts until it returns. None, with `then` never run,
    // when that is not reached within `limit`.
    #[cfg(debug_assertions)]
    pub(crate) async fn with_credential_writes_held<Fut: std::future::Future>(
        &self,
        limit: std::time::Duration,
        then: impl FnOnce() -> Fut,
    ) -> Option<Fut::Output> {
        let deadline = tokio::time::Instant::now() + limit;
        let settled = async {
            loop {
                {
                    let cell = lock_field(&self.session);
                    if cell.restore_attempted
                        && !cell.credentials.restore_pending
                        && !cell.credentials.save_pending
                        && (cell.current.is_none() || cell.credentials.remembered)
                    {
                        return;
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        };
        tokio::time::timeout_at(deadline, settled).await.ok()?;
        let owner = match &lock_field(&self.session).current {
            Some(session::Session::OAuth {
                renewal: Some(owner),
                ..
            }) => Some(owner.clone()),
            _ => None,
        };
        let _renewing = match &owner {
            Some(owner) => Some(
                tokio::time::timeout_at(deadline, owner.gate.lock())
                    .await
                    .ok()?,
            ),
            None => None,
        };
        let persistence = lock_field(&self.persistence).clone();
        let _saving = match &persistence {
            Some(persistence) => Some(
                tokio::time::timeout_at(deadline, persistence.gate.lock())
                    .await
                    .ok()?,
            ),
            None => None,
        };
        Some(then().await)
    }
}
