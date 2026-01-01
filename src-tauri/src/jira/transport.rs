use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::failure::JiraFailure;
use super::renewal::{
    renew_oauth, renewal_error, request_auth_snapshot, OAuthRenewal, OAuthRequestObservation,
};
use crate::http::{parse_numeric_header, unique_header_value};
use crate::jira_credentials::CredentialIssue;
use crate::time::cancellable_sleep;
use serde_json::Value;

pub(super) const PACE: Duration = Duration::from_millis(250); // gap between calls — under Atlassian's burst limit
const MAX_RETRIES: u32 = 6;
// Clamp a 429 Retry-After (Atlassian's docs show values like 1847s ≈ 31min) so one hostile/long
// header can't stall — and hang the user's Cancel on — a multi-minute pull.
const MAX_BACKOFF_SECS: u64 = 30;
// Pagination backstops: a misbehaving/looping cursor (the documented /search/jql infinite-loop
// bug) must not page forever and exhaust memory. 1000×100 = 100k issues / changelog entries —
// far beyond any real board, so hitting these means the server response is pathological.
pub(super) const MAX_SEARCH_PAGES: u32 = 1000;
pub(super) const MAX_CHANGELOG_PAGES: u32 = 1000;
#[derive(Clone)]
pub(super) enum RequestAuth {
    Fixed(String),
    OAuth {
        owner: Arc<OAuthRenewal>,
        epoch: u64,
    },
}

impl RequestAuth {
    // A Fixed bearer counts too: sign-in's reads and a session with no refresh token send the
    // Connect with Jira access token that way. Only a Basic header is an API token.
    fn is_connect_with_jira(&self) -> bool {
        match self {
            Self::OAuth { .. } => true,
            Self::Fixed(header) => header.starts_with("Bearer "),
        }
    }
}

// Clamp a 429 Retry-After (seconds) to a sane ceiling, or fall back to a capped exponential
// backoff (base 2s, doubling) when the header is absent/unparseable. Pure so it's unit-tested.
fn backoff_secs(retry_after: Option<u64>, attempt: u32) -> u64 {
    match retry_after {
        Some(s) => s.min(MAX_BACKOFF_SECS),
        None => (2u64 << attempt.min(5)).min(MAX_BACKOFF_SECS),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct NumericHeaderField {
    value: Option<u64>,
    invalid: bool,
}

impl NumericHeaderField {
    fn observe(&mut self, raw: &str) {
        if self.invalid {
            return;
        }
        match (self.value, parse_numeric_header(raw)) {
            (_, None) => {
                self.value = None;
                self.invalid = true;
            }
            (Some(old), Some(new)) if old != new => {
                self.value = None;
                self.invalid = true;
            }
            (None, Some(new)) => self.value = Some(new),
            _ => {}
        }
    }

    fn invalidate(&mut self) {
        self.value = None;
        self.invalid = true;
    }

    fn finish(self) -> Option<u64> {
        (!self.invalid).then_some(self.value).flatten()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct RawPointsRateLimit {
    quota: NumericHeaderField,
    window_s: NumericHeaderField,
    remaining: NumericHeaderField,
    reset_s: NumericHeaderField,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PointsRateLimitObservation {
    family: &'static str,
    policy: &'static str,
    quota: Option<u64>,
    window_s: Option<u64>,
    remaining: Option<u64>,
    reset_s: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct RequestRateLimitObservation {
    limit: Option<u64>,
    remaining: Option<u64>,
    reset_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct RateLimitObservation {
    points: Vec<PointsRateLimitObservation>,
    request: RequestRateLimitObservation,
    reason: Option<&'static str>,
    retry_after_s: Option<u64>,
    present: bool,
}

fn points_policy(raw: &str) -> Option<&'static str> {
    match raw.trim() {
        "\"global-app-quota\"" => Some("global-app-quota"),
        "\"tenant-app-quota\"" => Some("tenant-app-quota"),
        _ => None,
    }
}

fn observe_structured_rate_limit(
    headers: &reqwest::header::HeaderMap,
    header_name: &'static str,
    family: &'static str,
    policy_header: bool,
    observations: &mut std::collections::BTreeMap<(&'static str, &'static str), RawPointsRateLimit>,
) {
    for value in headers.get_all(header_name).iter() {
        let Ok(raw) = value.to_str() else { continue };
        for entry in raw.split(',') {
            let mut parts = entry.split(';');
            let Some(policy) = parts.next().and_then(points_policy) else {
                continue;
            };
            let point = observations.entry((family, policy)).or_default();
            for parameter in parts {
                let Some((name, value)) = parameter.trim().split_once('=') else {
                    match (policy_header, parameter.trim()) {
                        (true, "q") => point.quota.invalidate(),
                        (true, "w") => point.window_s.invalidate(),
                        (false, "r") => point.remaining.invalidate(),
                        (false, "t") => point.reset_s.invalidate(),
                        _ => {}
                    }
                    continue;
                };
                match (policy_header, name.trim()) {
                    (true, "q") => point.quota.observe(value.trim()),
                    (true, "w") => point.window_s.observe(value.trim()),
                    (false, "r") => point.remaining.observe(value.trim()),
                    (false, "t") => point.reset_s.observe(value.trim()),
                    _ => {} // Future/unknown parameters are deliberately neither retained nor logged.
                }
            }
        }
    }
}

fn parse_reset_at(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let shape_ok = matches!(bytes.len(), 17 | 20)
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && match bytes.len() {
            17 => bytes[16] == b'Z',
            20 => bytes[16] == b':' && bytes[19] == b'Z',
            _ => false,
        };
    if !shape_ok
        || bytes
            .iter()
            .enumerate()
            .any(|(i, b)| !matches!(i, 4 | 7 | 10 | 13 | 16 | 19) && !b.is_ascii_digit())
    {
        return None;
    }
    let year = raw[0..4].parse::<u16>().ok()?;
    let number = |start: usize, end: usize| raw[start..end].parse::<u8>().ok();
    let (month, day, hour, minute) = (
        number(5, 7)?,
        number(8, 10)?,
        number(11, 13)?,
        number(14, 16)?,
    );
    let leap_year = year % 400 == 0 || (year % 4 == 0 && year % 100 != 0);
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap_year => 29,
        2 => 28,
        _ => return None,
    };
    if year == 0 || day == 0 || day > days_in_month || hour > 23 || minute > 59 {
        return None;
    }
    match bytes.len() {
        17 => Some(format!(
            "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}Z"
        )),
        20 => {
            let second = number(17, 19)?;
            (second <= 59).then(|| {
                format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
            })
        }
        _ => None,
    }
}

fn parse_rate_limit_reason(raw: &str) -> Option<&'static str> {
    match raw {
        "jira-quota-global-based" => Some("jira-quota-global-based"),
        "jira-quota-tenant-based" => Some("jira-quota-tenant-based"),
        "jira-burst-based" => Some("jira-burst-based"),
        "jira-per-issue-on-write" => Some("jira-per-issue-on-write"),
        _ => None,
    }
}

fn parse_rate_limit_headers(headers: &reqwest::header::HeaderMap) -> RateLimitObservation {
    const OBSERVED_HEADERS: [&str; 9] = [
        "ratelimit-policy",
        "ratelimit",
        "beta-ratelimit-policy",
        "beta-ratelimit",
        "x-ratelimit-limit",
        "x-ratelimit-remaining",
        "x-ratelimit-reset",
        "ratelimit-reason",
        "retry-after",
    ];
    let mut raw_points = std::collections::BTreeMap::new();
    observe_structured_rate_limit(
        headers,
        "ratelimit-policy",
        "enforced",
        true,
        &mut raw_points,
    );
    observe_structured_rate_limit(headers, "ratelimit", "enforced", false, &mut raw_points);
    observe_structured_rate_limit(
        headers,
        "beta-ratelimit-policy",
        "beta",
        true,
        &mut raw_points,
    );
    observe_structured_rate_limit(headers, "beta-ratelimit", "beta", false, &mut raw_points);
    let points = raw_points
        .into_iter()
        .map(|((family, policy), raw)| PointsRateLimitObservation {
            family,
            policy,
            quota: raw.quota.finish(),
            window_s: raw.window_s.finish(),
            remaining: raw.remaining.finish(),
            reset_s: raw.reset_s.finish(),
        })
        .collect();
    RateLimitObservation {
        points,
        request: RequestRateLimitObservation {
            limit: unique_header_value(headers, "x-ratelimit-limit", parse_numeric_header),
            remaining: unique_header_value(headers, "x-ratelimit-remaining", parse_numeric_header),
            reset_at: unique_header_value(headers, "x-ratelimit-reset", parse_reset_at),
        },
        reason: unique_header_value(headers, "ratelimit-reason", parse_rate_limit_reason),
        retry_after_s: unique_header_value(headers, "retry-after", parse_numeric_header),
        present: OBSERVED_HEADERS
            .iter()
            .any(|name| headers.contains_key(*name)),
    }
}

fn known<T: std::fmt::Display>(value: Option<&T>) -> String {
    value
        .map(ToString::to_string)
        .unwrap_or_else(|| "unknown".to_string())
}

fn rate_limit_log_lines(label: &str, observation: &RateLimitObservation) -> Vec<String> {
    if !observation.present {
        return Vec::new();
    }
    let line = |points: Option<&PointsRateLimitObservation>| {
        format!(
            "rate limit: endpoint={label} points.family={} points.policy={} points.quota={} points.window_s={} points.remaining={} points.reset_s={} request.limit={} request.remaining={} request.reset_at={} reason={} retry_after_s={}",
            points.map(|p| p.family).unwrap_or("unknown"),
            points.map(|p| p.policy).unwrap_or("unknown"),
            known(points.and_then(|p| p.quota.as_ref())),
            known(points.and_then(|p| p.window_s.as_ref())),
            known(points.and_then(|p| p.remaining.as_ref())),
            known(points.and_then(|p| p.reset_s.as_ref())),
            known(observation.request.limit.as_ref()),
            known(observation.request.remaining.as_ref()),
            known(observation.request.reset_at.as_ref()),
            observation.reason.unwrap_or("unknown"),
            known(observation.retry_after_s.as_ref()),
        )
    };
    if observation.points.is_empty() {
        vec![line(None)]
    } else {
        observation
            .points
            .iter()
            .map(|points| line(Some(points)))
            .collect()
    }
}

// What a 429 means. Only a Connect with Jira (OAuth) request draws on Flowgauge's app-wide points
// pool (API-token traffic is outside the points pools), so only an OAuth request refused for the
// global pool stops at once, as SharedPoolExhausted, its reset the Retry-After or, without one,
// the enforced global policy's reset from the RateLimit header. Every other 429 is retried and,
// once the retries are spent, ends as this Throttled; it offers the API-token switch only to an
// OAuth request whose refusal named no known reason. Pure so it's unit-tested.
fn throttle_failure(
    label: &'static str,
    auth: &RequestAuth,
    rate_limits: &RateLimitObservation,
) -> JiraFailure {
    let oauth = auth.is_connect_with_jira();
    if oauth && rate_limits.reason == Some("jira-quota-global-based") {
        let global_reset_s = rate_limits
            .points
            .iter()
            .find(|p| p.family == "enforced" && p.policy == "global-app-quota")
            .and_then(|p| p.reset_s);
        return JiraFailure::SharedPoolExhausted {
            endpoint: label,
            reset: rate_limits.retry_after_s.or(global_reset_s),
        };
    }
    JiraFailure::Throttled {
        endpoint: label,
        retry: rate_limits.retry_after_s,
        offer_token: oauth && rate_limits.reason.is_none(),
    }
}

// Per-request backoff jitter (0..500ms) added ON TOP of backoff_secs so concurrent 429s on
// DIFFERENT issue-changelog endpoints (the bounded-concurrency window) don't retry in lockstep —
// the thundering-herd problem Atlassian's docs call out. Derived from the url + attempt via FNV-1a,
// so it's deterministic per request (unit-testable, no RNG dependency) yet differs across the
// concurrent per-key fetches. It only ever EXTENDS the wait, so a Retry-After is still honoured as
// a minimum. Pure so it's unit-tested.
fn backoff_jitter_ms(url: &reqwest::Url, attempt: u32) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325; // FNV-1a offset basis
    for b in url.as_str().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h ^= attempt as u64;
    h = h.wrapping_mul(0x0000_0100_0000_01b3);
    h % 500
}

// The page-envelope fields the three paged endpoints share, parsed ONE way so the loops can't
// drift on how absent isLast/total are defaulted (the divergence that planted the changelog
// truncation bug). isLast absent → false (keep paging); total absent → None (no backstop, never
// "truncate at page 1"); nextPageToken carried through for the token-based /search/jql loop.
pub(super) struct PageMeta {
    pub(super) is_last: bool,
    total: Option<u64>,
    pub(super) next_token: Option<String>,
}
pub(super) fn parse_page_meta(page: &Value) -> PageMeta {
    PageMeta {
        is_last: page
            .get("isLast")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        total: page.get("total").and_then(|v| v.as_u64()),
        next_token: page
            .get("nextPageToken")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    }
}
// startAt-paged termination (changelog, boards): stop on an explicit isLast, an empty page, or a
// PRESENT total being reached. An absent total is NEVER a stop signal (that was the truncation
// bug) — the caller's own count cap is the only other backstop. Pure so it's unit-tested.
pub(super) fn startat_done(meta: &PageMeta, start_at: u64, n: u64) -> bool {
    meta.is_last || n == 0 || meta.total.is_some_and(|t| start_at + n >= t)
}

// GET one JSON resource, honouring 429/Retry-After with bounded retries. The
// `label` is an endpoint name only (no key/body) so any surfaced error is safe.
pub(super) async fn get_json(
    client: &reqwest::Client,
    url: reqwest::Url,
    auth: &RequestAuth,
    label: &'static str,
    cancel: &AtomicBool,
) -> Result<Value, JiraFailure> {
    json_request(client, url, auth, label, None, cancel, |line| {
        log::info!("{line}");
    })
    .await
}

// POST twin of get_json — same retry/backoff/logging seam, a JSON body instead of a bare GET.
// Bulk changelog is POST-only, and a parallel POST helper would silently lose every one of the
// 429/Retry-After/jitter/cancellable-sleep behaviours json_request owns.
pub(super) async fn post_json(
    client: &reqwest::Client,
    url: reqwest::Url,
    auth: &RequestAuth,
    label: &'static str,
    body: &Value,
    cancel: &AtomicBool,
) -> Result<Value, JiraFailure> {
    json_request(client, url, auth, label, Some(body), cancel, |line| {
        log::info!("{line}");
    })
    .await
}

// `body` is the ONLY difference between the two verbs: None issues the GET, Some(b) posts b as
// JSON. Everything downstream (rate-limit observation, 429 clamping, status mapping) is shared.
async fn json_request(
    client: &reqwest::Client,
    url: reqwest::Url,
    auth: &RequestAuth,
    label: &'static str,
    body: Option<&Value>,
    cancel: &AtomicBool,
    mut emit_rate_limit_line: impl FnMut(String),
) -> Result<Value, JiraFailure> {
    let mut attempt = 0;
    let mut renewal_used = false;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(JiraFailure::Cancelled);
        }
        let (mut header, mut observed) = request_auth_snapshot(auth)?;
        if let (
            RequestAuth::OAuth { owner, epoch },
            Some(OAuthRequestObservation {
                generation,
                attempt: serial,
                renewal_due: true,
            }),
        ) = (auth, observed)
        {
            if !renewal_used {
                renewal_used = true;
                renew_oauth(owner, *epoch, generation, serial)
                    .await
                    .map_err(renewal_error)?;
                if cancel.load(Ordering::SeqCst) {
                    return Err(JiraFailure::Cancelled);
                }
                (header, observed) = request_auth_snapshot(auth)?;
            }
        }
        let req = match body {
            Some(b) => client.post(url.clone()).json(b),
            None => client.get(url.clone()),
        };
        let res = req
            .header("Authorization", header)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| JiraFailure::NetworkError { endpoint: label })?;
        let status = res.status();
        let rate_limits = parse_rate_limit_headers(res.headers());
        for line in rate_limit_log_lines(label, &rate_limits) {
            emit_rate_limit_line(line);
        }
        if status.as_u16() == 429 {
            let failure = throttle_failure(label, auth, &rate_limits);
            if matches!(failure, JiraFailure::SharedPoolExhausted { .. }) {
                return Err(failure);
            }
            // Honour Retry-After but CLAMP it (clients like python-jira cap at 60s; the docs
            // exemplify values like 1847s) and fall back to a capped exponential when it's
            // absent/unparseable; sleep cancellably so Cancel isn't dead during the backoff.
            // Backoff + per-request jitter (spreads concurrent 429s); sleep cancellably so Cancel
            // isn't dead during the backoff. Jitter only extends the wait → Retry-After still a min.
            let wait = Duration::from_secs(backoff_secs(rate_limits.retry_after_s, attempt))
                + Duration::from_millis(backoff_jitter_ms(&url, attempt));
            cancellable_sleep(wait, cancel)
                .await
                .map_err(|_| JiraFailure::Cancelled)?;
            attempt += 1;
            if attempt == MAX_RETRIES {
                return Err(failure);
            }
            continue;
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            if !renewal_used {
                if let (
                    RequestAuth::OAuth { owner, epoch },
                    Some(OAuthRequestObservation {
                        generation,
                        attempt: serial,
                        ..
                    }),
                ) = (auth, observed)
                {
                    renewal_used = true;
                    if cancel.load(Ordering::SeqCst) {
                        return Err(JiraFailure::Cancelled);
                    }
                    renew_oauth(owner, *epoch, generation, serial)
                        .await
                        .map_err(renewal_error)?;
                    if cancel.load(Ordering::SeqCst) {
                        return Err(JiraFailure::Cancelled);
                    }
                    continue;
                }
            }
            return Err(match auth {
                RequestAuth::OAuth { .. } => renewal_error(CredentialIssue::AuthFailed),
                RequestAuth::Fixed(_) => JiraFailure::AuthFailed,
            });
        }
        if status == reqwest::StatusCode::FORBIDDEN {
            return Err(JiraFailure::Forbidden);
        }
        if !status.is_success() {
            return Err(JiraFailure::HttpStatus {
                status: status.as_u16(),
                endpoint: label,
            });
        }
        return res
            .json::<Value>()
            .await
            .map_err(|_| JiraFailure::BadJson { endpoint: label });
    }
}

#[cfg(test)]
mod tests;
