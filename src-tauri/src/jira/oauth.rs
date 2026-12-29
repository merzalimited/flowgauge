use super::failure::JiraFailure;
use super::renewal::OAuthRenewal;
use super::session::{
    begin_credential_attempt, install_session, myself_account, ConnectInfo, CredentialStatus,
    JiraAccount, Session, SessionStatus,
};
use super::transport::{get_json, RequestAuth};
use super::validate::{valid_cloudid, valid_site};
use super::JiraSession;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::diagnostics::{event_line, result_detail};
use crate::http::http_client;
use crate::jira_credentials::{self};
use crate::sync::lock_field;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::State;

// The OAuth scopes, all CLASSIC (Atlassian forbids mixing classic + granular — ECO-143).
// read:jira-work covers the platform data we pull over 3LO (project search,
// /search/jql, changelog, /field, /project/{key}/statuses — all verified 3LO-OK,
// docs/SPEC-jira-data-capture.md §10); read:jira-user covers /myself (the connected user's
// displayName, which read:jira-work alone 401s — docs/SPEC-jira-data-capture.md §10 (c)).
// offline_access is NOT a read scope: it grants renewable background access through a rotating
// refresh token, and Atlassian's consent screen says so. It is requested because the refresh token
// is what a saved sign-in stores, so the privacy page and the app's own copy must disclose offline
// access for as long as this scope is requested; dropping the saved sign-in drops the scope too.
// We do NOT request the granular *:jira-software board scopes: over OAuth the agile board
// API is skipped entirely because it 401s over 3LO even WITH those scopes, so this stays a
// minimal classic-only set.
const OAUTH_SCOPES: &str = "read:jira-work read:jira-user offline_access";
// Atlassian's accessible-resources endpoint: with the bearer token it lists the sites the grant covers →
// the tenant cloudid + site url. FIXED host, no request input interpolated (no SSRF surface here).
const OAUTH_ACCESSIBLE_RESOURCES_URL: &str =
    "https://api.atlassian.com/oauth/token/accessible-resources";
// The loopback redirect port. Jira 3LO requires the redirect_uri to EXACTLY match the ONE callback URL
// registered in the Atlassian console (JRACLOUD-92180 — no wildcard/dynamic port), so this is a FIXED
// port, byte-identical to the console's `http://127.0.0.1:8117/callback`. High + uncommon to minimise the
// (rare) "port already in use" bind failure.
const OAUTH_LOOPBACK_PORT: u16 = 8117;
// Give up the loopback listen if the user never finishes the browser consent, so an abandoned flow can't
// hang the command forever.
const OAUTH_CALLBACK_TIMEOUT: Duration = Duration::from_secs(120);

pub(super) struct OAuthTokens {
    pub(super) access: String,
    pub(super) refresh: Option<String>,
    pub(super) expires_at: tokio::time::Instant,
    pub(super) renew_at: tokio::time::Instant,
}

// One shape-valid OAuth site the grant covers: the validated tenant cloudid (→ the OAuth data
// base), its .atlassian.net host, and the site display name. Held SERVER-SIDE only (in
// PendingOAuth) — the webview ever sees just {name, host} + an array index, NEVER the cloudid (the
// mis-pin guard). Deliberately does NOT derive Debug: the cloudid is security-relevant session
// state, and a derived Debug would print it the moment anyone `{:?}`-formats it (mirrors Session).
pub(super) struct SiteCandidate {
    pub(super) cloudid: String,
    pub(super) site_url: String,
    pub(super) name: String,
}

// The parked state of a multi-site OAuth login between jira_oauth_begin and jira_oauth_select_site:
// the bearer access token + the validated candidate array. jira_oauth_select_site reads the cloudid
// to pin FROM THIS ARRAY BY INDEX, so the webview only ever sends a position — a cross-tenant
// mis-pin is unrepresentable. NO Debug (the access token + cloudids must never be logged, like
// Session).
pub(super) struct PendingOAuth {
    // The complete grant stays parked until the picked site's record is written to the credential
    // store, preserving its token-response receipt deadlines.
    pub(super) tokens: OAuthTokens,
    pub(super) candidates: Vec<SiteCandidate>,
    // The auth epoch this login began under (stamped in jira_oauth_begin). jira_oauth_select_site
    // commits its session ONLY if this is still the current epoch — a disconnect/newer login that
    // bumped past it fences the stale commit out (CWE-613).
    pub(super) epoch: u64,
}

// One site choice handed to the webview picker: the display name + the .atlassian.net
// host ONLY — deliberately NO cloudid. The picker's option value is the ARRAY INDEX into the
// server-side candidates; jira_oauth_select_site reads the cloudid from that index (invariant:
// a cloudid never crosses the IPC boundary).
#[derive(Serialize)]
pub struct SiteChoice {
    name: String,
    host: String,
}

// jira_oauth_begin's result: either the login pinned a lone site outright (Connected — parity with
// jira_connect's displayName) or the grant covers several sites and the webview must pick one
// (ChooseSite, each option {name, host} + its implicit array index). `kind` tags the variant for the
// JS switch; the display_name field keeps its `displayName` wire name so the single-site path
// is unchanged (rename_all camelCases the VARIANTS, not the fields — hence the explicit rename).
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OAuthBeginResult {
    Connected {
        #[serde(rename = "displayName")]
        display_name: String,
    },
    ChooseSite {
        sites: Vec<SiteChoice>,
    },
}

// The OAuth data base: the tenant's REST calls go through api.atlassian.com/ex/jira/{cloudid}
// rather than the tenant's own host. The {cloudid} segment is guarded by valid_cloudid before it
// ever reaches here, so it can't smuggle a path/query fragment into this URL.
fn oauth_base(cloudid: &str) -> String {
    format!("https://api.atlassian.com/ex/jira/{cloudid}")
}

// Both code and refresh grants use this relay because it alone holds the client secret.
pub(super) fn oauth_relay_url(_state: &JiraSession) -> String {
    #[cfg(test)]
    if let Some(origin) = lock_field(&_state.oauth_origin_for_test).clone() {
        return format!("{origin}/relay");
    }
    env!("FLOWGAUGE_JIRA_BUILT_RELAY_URL").to_string()
}

// The public client ID this build signs in with, or None when it was built without the Jira settings.
fn oauth_client_id(_state: &JiraSession) -> Option<String> {
    #[cfg(test)]
    if lock_field(&_state.oauth_origin_for_test).is_some() {
        return Some("synthetic-client-id".into());
    }
    Some(env!("FLOWGAUGE_JIRA_BUILT_CLIENT_ID").to_string()).filter(|id| !id.is_empty())
}

fn oauth_resources_url(_state: &JiraSession) -> String {
    #[cfg(test)]
    if let Some(origin) = lock_field(&_state.oauth_origin_for_test).clone() {
        return format!("{origin}/oauth/token/accessible-resources");
    }
    OAUTH_ACCESSIBLE_RESOURCES_URL.to_string()
}

pub(super) fn oauth_api_base(_state: &JiraSession, cloudid: &str) -> String {
    #[cfg(test)]
    if let Some(origin) = lock_field(&_state.oauth_origin_for_test).clone() {
        return format!("{origin}/ex/jira/{cloudid}");
    }
    oauth_base(cloudid)
}

// Build the Atlassian consent URL opened in the system browser for the OAuth 3LO login. NEVER
// carries the client_secret — only the public client_id, so this URL is safe to hand to the OS
// browser process. Params percent-encoded by Url::parse_with_params.
fn build_authorize_url(
    client_id: &str,
    redirect_uri: &str,
    state: &str,
) -> Result<String, JiraFailure> {
    let url = reqwest::Url::parse_with_params(
        "https://auth.atlassian.com/authorize",
        &[
            ("audience", "api.atlassian.com"),
            ("client_id", client_id),
            ("scope", OAUTH_SCOPES),
            ("redirect_uri", redirect_uri),
            ("state", state),
            ("response_type", "code"),
            ("prompt", "consent"),
        ],
    )
    .map_err(|_| JiraFailure::BadUrl)?;
    Ok(url.to_string())
}

// CSRF guard for the loopback callback — reject an empty expected so a stripped/blank state param
// can never pass.
fn state_matches(expected: &str, got: &str) -> bool {
    !expected.is_empty() && expected == got
}

// What one loopback connection's request line means for this sign-in. Debug only for the tests'
// assert_eq!: the Callback arm carries the authorization code, and a release binary has no way to format it.
#[cfg_attr(test, derive(Debug, PartialEq))]
enum LoopbackRequest {
    Callback { code: String },
    Denied,
    Failed,
    Ignore,
}

// Classify a loopback request line against this attempt's CSRF `state`. Only Atlassian's redirect for this
// attempt counts: a GET to exactly /callback whose `state` matches, carrying a non-empty `error` (which wins
// over a code: access_denied → Denied, any other value → Failed) or a non-empty `code`. Everything else (a
// local port scanner's probe, a TLS hello, a stale or forged callback) is Ignore, so no other local process
// can end the sign-in or supply its code. `error_description` is never read. Pure → unit-tested.
fn classify_loopback_request(first_line: &str, expected_state: &str) -> LoopbackRequest {
    let Some(target) = request_target_from_line(first_line) else {
        return LoopbackRequest::Ignore;
    };
    let Ok(url) = reqwest::Url::parse("http://127.0.0.1/").and_then(|base| base.join(&target))
    else {
        return LoopbackRequest::Ignore;
    };
    if url.path() != "/callback" {
        return LoopbackRequest::Ignore;
    }
    let (mut code, mut state, mut error) = (None, None, None);
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            _ => {}
        }
    }
    if !state_matches(expected_state, state.as_deref().unwrap_or("")) {
        return LoopbackRequest::Ignore;
    }
    match (error, code) {
        (Some(e), _) if e == "access_denied" => LoopbackRequest::Denied,
        (Some(e), _) if !e.is_empty() => LoopbackRequest::Failed,
        (_, Some(code)) if !code.is_empty() => LoopbackRequest::Callback { code },
        _ => LoopbackRequest::Ignore,
    }
}

// The body the desktop POSTs to the relay for the code→token swap. It carries NO
// client_id/client_secret — the relay injects those server-side, so the secret never lives in the
// desktop process.
fn relay_grant_body(code: &str, redirect_uri: &str) -> Value {
    json!({ "grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri })
}

// Classify a failed relay exchange from status + one fixed provenance header only. The response
// body is structurally unavailable here, and every output is a fixed code so OAuth material or
// arbitrary relay text can never be retained, logged, or surfaced through this seam.
fn token_swap_failure(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> JiraFailure {
    const SOURCE_HEADER: &str = "x-flowgauge-rate-limit-source";
    if status != reqwest::StatusCode::TOO_MANY_REQUESTS {
        return JiraFailure::TokenSwapFailed;
    }
    let mut classification: Option<JiraFailure> = None;
    for value in headers.get_all(SOURCE_HEADER).iter() {
        let next = match value.to_str() {
            Ok("relay") => JiraFailure::TokenSwapRateLimitedRelay,
            Ok("atlassian") => JiraFailure::TokenSwapRateLimitedAtlassian,
            _ => return JiraFailure::TokenSwapRateLimitedUnknown,
        };
        if classification.as_ref().is_some_and(|prior| *prior != next) {
            return JiraFailure::TokenSwapRateLimitedUnknown;
        }
        classification = Some(next);
    }
    classification.unwrap_or(JiraFailure::TokenSwapRateLimitedUnknown)
}

// Generate an unguessable CSRF `state`: 32 OS-random bytes, URL-safe base64 (no padding) so it needs no
// percent-encoding in the authorize URL. Unique per call → binds this login attempt to its own callback.
fn generate_oauth_state() -> Result<String, JiraFailure> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).map_err(|_| JiraFailure::RngFailed)?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

// Extract the request target (path+query) from a GET request line, e.g.
// "GET /callback?code=x&state=y HTTP/1.1" → "/callback?code=x&state=y" (the middle whitespace-delimited
// token). None unless the line is exactly three whitespace-delimited tokens (RFC 7230 s3.1.1: method,
// request-target, HTTP-version), the method is exactly GET (the only method a browser redirect uses) and the
// third token starts with `HTTP/`. Pure → unit-tested.
fn request_target_from_line(line: &str) -> Option<String> {
    let mut parts = line.split_whitespace();
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("GET"), Some(target), Some(version), None) if version.starts_with("HTTP/") => {
            Some(target.to_string())
        }
        _ => None,
    }
}

// Parse Atlassian's accessible-resources array → EVERY shape-valid site the grant covers, as a
// validated, deduped candidate list the picker shows BY INDEX only. Each candidate's
// cloudid + host are guarded (valid_cloudid + valid_site) so a malformed/hostile response can't
// smuggle a bad cloudid into oauth_base or a spoofed host into the session pin; site_url is the
// resource `url` with the https:// scheme (and any trailing slash) stripped — the bare host, matching
// Session::Basic + jira_session_status. A container whose per-resource `scopes` array carries NO Jira
// scope (a scope string containing "jira") is DROPPED — a Confluence-only site would otherwise show
// as a dead pick that 401s every Jira call. Deduped by cloudid (a tenant can appear twice across
// product grants), keeping the first occurrence. Empty input or all-invalid → Err(NoAccessibleSites).
// The webview NEVER receives a cloudid from this — only {name, host} by index. Pure → unit-tested.
pub(super) fn parse_accessible_resources(
    resources: &Value,
) -> Result<Vec<SiteCandidate>, JiraFailure> {
    let mut out: Vec<SiteCandidate> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for res in resources.as_array().into_iter().flatten() {
        let cloudid = res
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !valid_cloudid(&cloudid) {
            continue;
        }
        let url = res.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let site = url
            .strip_prefix("https://")
            .unwrap_or(url)
            .trim_end_matches('/');
        if !valid_site(site) {
            continue;
        }
        // Drop a container the grant covers for a NON-Jira product only (a scopes array with no
        // "jira" scope, or none at all — fail closed) so a Confluence-only site never shows as a
        // pick that 401s every call. Scopes are fixed API identifiers (always lowercase), so a plain
        // substring test is enough.
        let has_jira_scope = res
            .get("scopes")
            .and_then(|v| v.as_array())
            .is_some_and(|scopes| {
                scopes
                    .iter()
                    .any(|s| s.as_str().is_some_and(|s| s.contains("jira")))
            });
        if !has_jira_scope {
            continue;
        }
        // Dedupe by cloudid (the tenant identity), keeping the first occurrence's name/host.
        if !seen.insert(cloudid.clone()) {
            continue;
        }
        let name = res
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        out.push(SiteCandidate {
            cloudid,
            site_url: site.to_string(),
            name,
        });
    }
    if out.is_empty() {
        return Err(JiraFailure::NoAccessibleSites);
    }
    Ok(out)
}

// Resolve a site pick by ARRAY INDEX into the pre-validated candidate list — the load-bearing
// security seam: the webview sends only an index, and Rust reads the cloudid to pin from its OWN
// array by position, so a cross-tenant mis-pin is structurally impossible. Bounds-checked: an
// out-of-range index errors, it NEVER silently falls back to candidate 0. Pure → unit-tested.
fn select_candidate(
    candidates: &[SiteCandidate],
    index: usize,
) -> Result<&SiteCandidate, JiraFailure> {
    candidates.get(index).ok_or(JiraFailure::InvalidSiteIndex)
}

async fn swap_oauth_token(
    client: &reqwest::Client,
    relay_url: &str,
    grant_body: &Value,
) -> Result<Value, JiraFailure> {
    let token_res = client
        .post(relay_url)
        .json(grant_body)
        .send()
        .await
        .map_err(|_| JiraFailure::TokenSwapNetwork)?;
    if !token_res.status().is_success() {
        return Err(token_swap_failure(token_res.status(), token_res.headers()));
    }
    token_res
        .json()
        .await
        .map_err(|_| JiraFailure::TokenSwapBadjson)
}

// Serve connections on the fixed loopback port one at a time until Atlassian's redirect for this attempt
// arrives (classify_loopback_request against `expected_state`): its code returns Ok(code) behind a tiny
// received page; its error redirect returns Err(ConsentDenied) or Err(AuthorizeFailed) behind a
// no-access page. Every other connection that sends bytes gets a 404 and listening continues; one that
// sends nothing within its read slice is dropped unanswered. BLOCKING socket I/O — MUST run under
// tauri::async_runtime::spawn_blocking. Uses
// a nonblocking poll so it can time out (OAUTH_CALLBACK_TIMEOUT) if the user abandons the browser consent,
// and so it returns Err(Cancelled) at the next poll once `cancelled` (JiraSession::oauth_cancel) is true.
fn listen_for_callback(
    listener: std::net::TcpListener,
    deadline: Instant,
    cancelled: impl Fn() -> bool,
    expected_state: &str,
) -> Result<String, JiraFailure> {
    use std::io::{Read, Write};
    listener
        .set_nonblocking(true)
        .map_err(|_| JiraFailure::LoopbackListen)?;
    loop {
        // The user cancelled the sign-in: stop listening and release the port.
        if cancelled() {
            return Err(JiraFailure::Cancelled);
        }
        // Overall budget: an abandoned flow (or a local process that connects and never sends) gives up
        // here rather than holding the port forever. Checked BEFORE each accept so a timed-out read below
        // loops back into this guard.
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(JiraFailure::CallbackTimeout);
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                // Force the accepted socket to BLOCKING with a bounded read timeout. Whether it inherits the
                // listener's nonblocking mode is platform-dependent (macOS DOES inherit it, Linux does not) —
                // and BOTH untreated modes are wrong: a nonblocking read can return WouldBlock before the
                // browser's request bytes land, discarding a legitimate callback; a plain blocking read on a
                // silent local connection would wedge forever (a login DoS, since we serve one connection at
                // a time). Blocking + a timeout makes read() WAIT for the request (up to the smaller of 5s and
                // the remaining budget) yet never hang; a connection that is not this attempt's redirect is
                // discarded and we keep listening for the real one until the deadline. The wait is sliced
                // into reads of at most 200ms with the cancel bit checked before each, so Cancel stays
                // responsive while a silent connection is being read.
                let _ = stream.set_nonblocking(false);
                let read_until = Instant::now() + std::cmp::min(Duration::from_secs(5), remaining);
                let mut buf = [0u8; 4096];
                let n = loop {
                    if cancelled() {
                        return Err(JiraFailure::Cancelled);
                    }
                    let left = read_until.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        break 0;
                    }
                    let _ = stream
                        .set_read_timeout(Some(std::cmp::min(Duration::from_millis(200), left)));
                    match stream.read(&mut buf) {
                        Ok(n) => break n,
                        Err(ref e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) => {}
                        Err(_) => break 0,
                    }
                };
                if n > 0 {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    let no_access = "<html><body>Flowgauge did not receive Jira access. Return to the app to see why; you can close this tab.</body></html>";
                    let (outcome, body) = match classify_loopback_request(
                        text.lines().next().unwrap_or(""),
                        expected_state,
                    ) {
                        LoopbackRequest::Callback { code } => (
                            Ok(code),
                            "<html><body>Flowgauge received your sign-in. Return to the app to finish connecting; you can close this tab.</body></html>",
                        ),
                        LoopbackRequest::Denied => (Err(JiraFailure::ConsentDenied), no_access),
                        LoopbackRequest::Failed => (Err(JiraFailure::AuthorizeFailed), no_access),
                        LoopbackRequest::Ignore => {
                            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 10\r\nConnection: close\r\n\r\nNot found.");
                            let _ = stream.flush();
                            std::thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                    return outcome;
                }
                // No bytes on this connection (instant EOF / read timeout / read error): drop it unanswered,
                // pausing briefly so a local flood of connect-then-close can't busy-spin the accept loop.
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(_) => return Err(JiraFailure::LoopbackAccept),
        }
    }
}

// OAuth 2.0 (3LO) login. Opens the Atlassian consent screen in the system browser, catches the
// authorization-code redirect on the FIXED loopback port (8117 — exact-matched to the console callback, since
// Jira 3LO forbids dynamic ports: JRACLOUD-92180), swaps the code for a bearer token via the relay (which
// injects the confidential secret server-side), then resolves EVERY site the grant covers from
// accessible-resources. A lone site is pinned outright (returns Connected{displayName}, parity with
// jira_connect); a grant spanning several sites returns ChooseSite (each {name, host} + its index) and PARKS
// the validated candidates for jira_oauth_select_site to pin BY INDEX — the webview never receives a cloudid.
// SECURITY: the client_secret never touches this process; the access token is held ONLY in the in-memory
// session/pending (never persisted/logged; neither derives Debug); the refresh token goes only to the
// credential store record (install_oauth) and is never logged; a CSRF `state` binds the callback; every
// interpolated id (cloudid, site) is shape-validated before use.
#[tauri::command]
pub async fn jira_oauth_begin(
    app: tauri::AppHandle,
    state: State<'_, JiraSession>,
    on_status: Channel<SessionStatus>,
) -> Result<OAuthBeginResult, JiraFailure> {
    let r = jira_oauth_begin_impl(app, state, on_status).await;
    log::info!("{}", event_line("oauth begin", &result_detail(&r)));
    r
}

async fn jira_oauth_begin_impl(
    app: tauri::AppHandle,
    state: State<'_, JiraSession>,
    on_status: Channel<SessionStatus>,
) -> Result<OAuthBeginResult, JiraFailure> {
    use tauri_plugin_opener::OpenerExt;
    sign_in_through_browser(
        &state,
        on_status,
        || std::net::TcpListener::bind(("127.0.0.1", OAUTH_LOOPBACK_PORT)),
        |url| app.opener().open_url(url, None::<&str>).is_ok(),
    )
    .await
}

// The browser sign-in itself, with the loopback bind and the browser launch passed in so a test can
// drive it without port 8117 or a real browser.
async fn sign_in_through_browser(
    state: &JiraSession,
    on_status: Channel<SessionStatus>,
    bind_loopback: impl FnOnce() -> std::io::Result<std::net::TcpListener>,
    open_consent: impl FnOnce(&str) -> bool,
) -> Result<OAuthBeginResult, JiraFailure> {
    let client_id = oauth_client_id(state).ok_or(JiraFailure::OauthNotConfigured)?;
    let seen = current_oauth_attempt(state);
    // Clear any pending site-choice left by an abandoned prior login, so a fresh begin can never
    // leave a stale candidate array a later select could pin against.
    *lock_field(&state.pending_oauth) = None;
    let csrf_state = generate_oauth_state()?;
    let redirect_uri = format!("http://127.0.0.1:{OAUTH_LOOPBACK_PORT}/callback");

    // Bind the loopback listener BEFORE opening the browser so the port is ready when Atlassian redirects.
    let listener = bind_loopback().map_err(|_| JiraFailure::PortInUse)?;

    let authorize_url = build_authorize_url(&client_id, &redirect_uri, &csrf_state)?;
    if !open_consent(&authorize_url) {
        return Err(JiraFailure::BrowserOpenFailed);
    }
    let attempt = claim_oauth_attempt(state, seen)?;

    // Blocking accept off the async runtime.
    let deadline = Instant::now() + OAUTH_CALLBACK_TIMEOUT;
    let oauth_cancel = std::sync::Arc::clone(&state.oauth_cancel);
    // The listener returns only the code from Atlassian's redirect carrying this attempt's CSRF state.
    let code = tauri::async_runtime::spawn_blocking(move || {
        listen_for_callback(
            listener,
            deadline,
            || oauth_cancel.load(Ordering::SeqCst),
            &csrf_state,
        )
    })
    .await
    .map_err(|_| JiraFailure::CallbackJoin)??;
    // A Cancel or newer sign-in that raced the callback wins: never spend the code once overtaken.
    still_current(state, current_oauth_attempt(state), attempt)?;

    // Swap the code for a bearer token via the relay (secret injected server-side).
    let client = http_client().map_err(|_| JiraFailure::ClientInit)?;
    let token_json = swap_oauth_token(
        &client,
        &oauth_relay_url(state),
        &relay_grant_body(&code, &redirect_uri),
    )
    .await?;
    finish_oauth_grant(state, attempt, on_status, &client, &token_json).await
}

// Everything a sign-in does once the relay has answered: read the tokens, resolve the sites the
// grant covers, then pin a lone site or park the choice for jira_oauth_select_site.
pub(super) async fn finish_oauth_grant(
    state: &JiraSession,
    attempt: u64,
    on_status: Channel<SessionStatus>,
    client: &reqwest::Client,
    token_json: &Value,
) -> Result<OAuthBeginResult, JiraFailure> {
    still_current(state, current_oauth_attempt(state), attempt)?;
    let tokens = oauth_tokens(token_json, tokio::time::Instant::now())?;

    // Resolve EVERY site the grant covers from accessible-resources (direct to Atlassian, bearer-authed).
    let bearer = format!("Bearer {}", tokens.access);
    let no_cancel = AtomicBool::new(false);
    let ar_url =
        reqwest::Url::parse(&oauth_resources_url(state)).map_err(|_| JiraFailure::BadUrl)?;
    let resources = get_json(
        client,
        ar_url,
        &RequestAuth::Fixed(bearer.clone()),
        "/accessible-resources",
        &no_cancel,
    )
    .await?;
    let mut candidates = parse_accessible_resources(&resources)?;

    // Stamp this login's auth epoch HERE — after a valid grant, just before the fence-relevant work
    // (the single-site /myself await, or parking for a select) — NOT at the top: an earlier bump
    // spanning the whole consent window would let a concurrent begin that bumped-then-failed (e.g.
    // port-in-use) false-supersede this legitimate login. A later disconnect/connect bumps past this,
    // so the commit below (or a matching select) fences itself out instead of resurrecting a session
    // the user meanwhile disconnected (CWE-613).
    // The oauth_attempt gate is held across the stamp, so a sign-in overtaken before it never stamps.
    let my_epoch = {
        let attempt_gate = lock_field(&state.oauth_attempt);
        still_current(state, *attempt_gate, attempt)?;
        begin_credential_attempt(state, on_status)
    };

    // More than one site → hand the webview the choices ({name, host} ONLY — never a cloudid) and PARK
    // the validated candidates server-side for jira_oauth_select_site to pin BY INDEX (mis-pin guard).
    if candidates.len() > 1 {
        let sites = candidates
            .iter()
            .map(|c| SiteChoice {
                name: c.name.clone(),
                host: c.site_url.clone(),
            })
            .collect();
        *lock_field(&state.pending_oauth) = Some(PendingOAuth {
            tokens,
            candidates,
            epoch: my_epoch,
        });
        return Ok(OAuthBeginResult::ChooseSite { sites });
    }

    // Exactly one site (parse_accessible_resources errors on zero) → pin it now, exactly as before.
    let candidate = candidates.remove(0);
    let account = oauth_myself_account(
        client,
        &bearer,
        &oauth_api_base(state, &candidate.cloudid),
        &no_cancel,
    )
    .await?;
    let display_name = account.name.clone();
    install_oauth(state, my_epoch, &candidate, account, tokens).await?;
    Ok(OAuthBeginResult::Connected { display_name })
}

// Read the relay's token response. A sign-in is refused without a usable access token; the refresh
// token is optional here, and its absence is reported by install_session, not treated as a failure.
pub(super) fn oauth_tokens(
    token_json: &Value,
    received_at: tokio::time::Instant,
) -> Result<OAuthTokens, JiraFailure> {
    let usable = |key: &str| {
        token_json
            .get(key)
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty() && !token.chars().any(char::is_control))
            .map(str::to_string)
    };
    let access = usable("access_token").ok_or(JiraFailure::NoAccessToken)?;
    let refresh = if token_json
        .get("refresh_token")
        .is_some_and(|v| !v.is_null())
    {
        Some(usable("refresh_token").ok_or(JiraFailure::TokenSwapBadjson)?)
    } else {
        None
    };
    let seconds = token_json
        .get("expires_in")
        .and_then(Value::as_u64)
        .filter(|seconds| *seconds > 0)
        .ok_or(JiraFailure::TokenSwapBadjson)?;
    let lifetime = Duration::from_secs(seconds);
    let lead = Duration::from_secs(60).min(lifetime / 10);
    let expires_at = received_at
        .checked_add(lifetime)
        .ok_or(JiraFailure::TokenSwapBadjson)?;
    let renew_at = received_at
        .checked_add(lifetime - lead)
        .ok_or(JiraFailure::TokenSwapBadjson)?;
    Ok(OAuthTokens {
        access,
        refresh,
        expires_at,
        renew_at,
    })
}

// Fetch the connected user's account via the tenant's OAuth base (parity with jira_connect's
// ConnectInfo). Shared by the single-site begin path and jira_oauth_select_site so the two can't
// drift on how /myself is called or how an absent name defaults.
pub(super) async fn oauth_myself_account(
    client: &reqwest::Client,
    bearer: &str,
    base: &str,
    cancel: &AtomicBool,
) -> Result<JiraAccount, JiraFailure> {
    let myself_url = reqwest::Url::parse(&format!("{base}/rest/api/3/myself"))
        .map_err(|_| JiraFailure::BadUrl)?;
    let me = get_json(
        client,
        myself_url,
        &RequestAuth::Fixed(bearer.into()),
        "/myself",
        cancel,
    )
    .await?;
    Ok(myself_account(&me))
}

// Complete a MULTI-site OAuth login by pinning the site the user picked — BY INDEX into the candidate
// array jira_oauth_begin parked server-side. Rust reads the cloudid from its OWN pre-validated array by
// position; the webview never sends (or sees) a cloudid, so a cross-tenant mis-pin is structurally
// impossible. A missing pending errors (NotPending); an out-of-range index errors (never pins
// candidate 0). Taking the pending up front means every error path also clears it (fail closed). On
// success stores Session::OAuth (parity with begin's single-site path) and returns the connected user's
// displayName. Logging wrapper (see jira_connect): logs the outcome, never the token/name.
#[tauri::command]
pub async fn jira_oauth_select_site(
    state: State<'_, JiraSession>,
    index: usize,
    on_status: Channel<SessionStatus>,
) -> Result<ConnectInfo, JiraFailure> {
    let r = jira_oauth_select_site_impl(state, index, on_status).await;
    log::info!("{}", event_line("oauth select site", &result_detail(&r)));
    r
}

pub(super) async fn jira_oauth_select_site_impl(
    state: State<'_, JiraSession>,
    index: usize,
    on_status: Channel<SessionStatus>,
) -> Result<ConnectInfo, JiraFailure> {
    // Consume the parked pending: a select with no pending login is a bug/replay → error rather than
    // pin anything. Taking it here (not peeking) means a bad index / a failed /myself below also clears
    // it — no stale candidate array survives a failed select.
    let pending = lock_field(&state.pending_oauth)
        .take()
        .ok_or(JiraFailure::NotPending)?;
    // This attempt's epoch, captured from the parked login BEFORE the /myself await below.
    let my_epoch = pending.epoch;
    // Pin BY INDEX into Rust's OWN validated array (never a cloudid from JS): out-of-range errors.
    let candidate = select_candidate(&pending.candidates, index)?;
    {
        let mut cell = lock_field(&state.session);
        if cell.epoch != my_epoch {
            return Err(JiraFailure::Superseded);
        }
        cell.observer = Some(on_status);
    }
    let client = http_client().map_err(|_| JiraFailure::ClientInit)?;
    let bearer = format!("Bearer {}", pending.tokens.access);
    let no_cancel = AtomicBool::new(false);
    let account = oauth_myself_account(
        &client,
        &bearer,
        &oauth_api_base(&state, &candidate.cloudid),
        &no_cancel,
    )
    .await?;
    let display_name = account.name.clone();
    let credentials = install_oauth(&state, my_epoch, candidate, account, pending.tokens).await?;
    Ok(ConnectInfo {
        display_name,
        credentials,
    })
}

// Cooperative cancel for a pending OAuth sign-in. Flips the bit the loopback listen polls, so
// jira_oauth_begin returns Err(Cancelled) at its next poll and releases the port. Sync: it takes only
// the oauth_attempt lock, which no await holds. Harmless when no sign-in is pending — the next claim
// clears the bit.
#[tauri::command]
pub fn jira_oauth_cancel(state: State<'_, JiraSession>) {
    request_oauth_cancel(&state);
}

// The cancel itself, cut out of the command only because tauri::State has no constructor outside
// command dispatch, so a test can reach it no other way. The bit is set under the attempt lock, so a
// claim racing it cannot clear it.
fn request_oauth_cancel(session: &JiraSession) {
    {
        let mut attempt_gate = lock_field(&session.oauth_attempt);
        session.oauth_cancel.store(true, Ordering::SeqCst);
        *attempt_gate += 1;
    }
    log::info!("{}", event_line("oauth cancelled", ""));
}

pub(super) fn current_oauth_attempt(state: &JiraSession) -> u64 {
    *lock_field(&state.oauth_attempt)
}

// Claims the attempt a begin read at its start, refused if anything moved the gate since; clears a
// Cancel left by an earlier sign-in.
pub(super) fn claim_oauth_attempt(state: &JiraSession, seen: u64) -> Result<u64, JiraFailure> {
    let mut attempt_gate = lock_field(&state.oauth_attempt);
    still_current(state, *attempt_gate, seen)?;
    *attempt_gate += 1;
    state.oauth_cancel.store(false, Ordering::SeqCst);
    Ok(*attempt_gate)
}

// Ends any browser sign-in still before its stamp: a Disconnect or an email-and-token connect.
pub(super) fn end_oauth_attempt(state: &JiraSession) {
    *lock_field(&state.oauth_attempt) += 1;
}

// The gate is compared before the bit, so a Cancel left by an earlier sign-in never stops this one.
fn still_current(state: &JiraSession, current: u64, attempt: u64) -> Result<(), JiraFailure> {
    if current == attempt {
        Ok(())
    } else if state.oauth_cancel.load(Ordering::SeqCst) {
        Err(JiraFailure::Cancelled)
    } else {
        Err(JiraFailure::Superseded)
    }
}

// The session and secure-store record receive the same validated provider pair.
pub(super) fn oauth_session(
    state: &JiraSession,
    cloudid: String,
    site_url: String,
    account: JiraAccount,
    tokens: OAuthTokens,
) -> Result<Session, JiraFailure> {
    let renewal = if tokens.refresh.is_some() {
        Some(Arc::new(OAuthRenewal {
            cell: Arc::downgrade(&state.session),
            persistence: lock_field(&state.persistence)
                .clone()
                .ok_or(JiraFailure::StorageUnconfigured)?,
            relay_url: oauth_relay_url(state),
            gate: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
            retired: AtomicBool::new(false),
        }))
    } else {
        None
    };
    Ok(Session::OAuth {
        cloudid,
        site_url,
        account,
        access: tokens.access,
        refresh: tokens.refresh,
        expires_at: tokens.expires_at,
        renew_at: tokens.renew_at,
        generation: 0,
        attempt: 0,
        last_result: None,
        timer_enabled: true,
        renewal,
    })
}

pub(super) async fn install_oauth(
    state: &JiraSession,
    mine: u64,
    candidate: &SiteCandidate,
    account: JiraAccount,
    tokens: OAuthTokens,
) -> Result<CredentialStatus, JiraFailure> {
    let record = tokens.refresh.clone().map(|refresh| {
        jira_credentials::encode_oauth_record(
            candidate.cloudid.clone(),
            candidate.site_url.clone(),
            refresh,
        )
    });
    let session = oauth_session(
        state,
        candidate.cloudid.clone(),
        candidate.site_url.clone(),
        account,
        tokens,
    )?;
    install_session(state, mine, session, record).await
}

#[cfg(test)]
mod tests;
