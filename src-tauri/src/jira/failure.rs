use crate::diagnostics::LogDetail;
use serde::Serialize;
use std::fmt;

// Why a Jira sign-in, site choice, disconnect, board read or pull failed, as the page receives it:
// `{kind, ...context}`. The kind is a fixed code and the context only a status, an endpoint label, a
// count of seconds or a flag, so no variant can carry a token, a body or a header: the `Copy` derive
// keeps owned text out, because a `String` field would stop it compiling. Display is the diagnostics
// line and the per-issue kind a pull reports as data; it stays exactly the fixed string each failure
// was before it was typed.
// `Oauth` is spelled that way because kebab-case would turn `OAuth` into `o-auth`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum JiraFailure {
    InvalidSite,
    InvalidCredential,
    ClientInit,
    BadUrl,
    AuthFailed,
    Forbidden,
    Cancelled,
    Superseded,
    StorageUnconfigured,
    StorageBlockFailed,
    OauthRenewalAuthFailed,
    OauthRenewalNetwork,
    OauthRenewalUnavailable,
    OauthNotConfigured,
    RngFailed,
    PortInUse,
    BrowserOpenFailed,
    LoopbackListen,
    LoopbackAccept,
    CallbackTimeout,
    CallbackJoin,
    ConsentDenied,
    AuthorizeFailed,
    TokenSwapNetwork,
    TokenSwapFailed,
    TokenSwapBadjson,
    TokenSwapRateLimitedRelay,
    TokenSwapRateLimitedAtlassian,
    TokenSwapRateLimitedUnknown,
    NoAccessToken,
    NoAccessibleSites,
    NotPending,
    InvalidSiteIndex,
    InvalidProject,
    NotConnected,
    SiteMismatch,
    InvalidCloudid,
    SearchPaginationOverflow,
    ChangelogOverflow,
    ChangelogBulkOmitsMoved,
    ChangelogBadTimestamp,
    ChangelogPageShape,
    ChangelogBulkShape,
    NetworkError {
        endpoint: &'static str,
    },
    HttpStatus {
        status: u16,
        endpoint: &'static str,
    },
    BadJson {
        endpoint: &'static str,
    },
    // `retry` is the last 429's Retry-After in seconds; `offer_token` says whether switching to an
    // API-token sign-in is worth offering.
    Throttled {
        endpoint: &'static str,
        retry: Option<u64>,
        offer_token: bool,
    },
    // Flowgauge's app-wide Jira allowance, shared by every site signed in through it, is spent;
    // `reset` is the seconds until it resets: the refusal's Retry-After, else the global policy's
    // reset from its RateLimit header.
    SharedPoolExhausted {
        endpoint: &'static str,
        reset: Option<u64>,
    },
    PaginationStalled {
        endpoint: &'static str,
    },
}

impl fmt::Display for JiraFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidSite => f.write_str("invalid-site"),
            Self::InvalidCredential => f.write_str("invalid-credential"),
            Self::ClientInit => f.write_str("client-init"),
            Self::BadUrl => f.write_str("bad-url"),
            Self::AuthFailed => f.write_str("auth-failed"),
            Self::Forbidden => f.write_str("forbidden"),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Superseded => f.write_str("superseded"),
            Self::StorageUnconfigured => f.write_str("storage-unconfigured"),
            Self::StorageBlockFailed => f.write_str("storage-block-failed"),
            Self::OauthRenewalAuthFailed => f.write_str("oauth-renewal-auth-failed"),
            Self::OauthRenewalNetwork => f.write_str("oauth-renewal-network"),
            Self::OauthRenewalUnavailable => f.write_str("oauth-renewal-unavailable"),
            Self::OauthNotConfigured => f.write_str("oauth-not-configured"),
            Self::RngFailed => f.write_str("rng-failed"),
            Self::PortInUse => f.write_str("port-in-use"),
            Self::BrowserOpenFailed => f.write_str("browser-open-failed"),
            Self::LoopbackListen => f.write_str("loopback-listen"),
            Self::LoopbackAccept => f.write_str("loopback-accept"),
            Self::CallbackTimeout => f.write_str("callback-timeout"),
            Self::CallbackJoin => f.write_str("callback-join"),
            Self::ConsentDenied => f.write_str("consent-denied"),
            Self::AuthorizeFailed => f.write_str("authorize-failed"),
            Self::TokenSwapNetwork => f.write_str("token-swap-network"),
            Self::TokenSwapFailed => f.write_str("token-swap-failed"),
            Self::TokenSwapBadjson => f.write_str("token-swap-badjson"),
            Self::TokenSwapRateLimitedRelay => f.write_str("token-swap-rate-limited-relay"),
            Self::TokenSwapRateLimitedAtlassian => f.write_str("token-swap-rate-limited-atlassian"),
            Self::TokenSwapRateLimitedUnknown => f.write_str("token-swap-rate-limited-unknown"),
            Self::NoAccessToken => f.write_str("no-access-token"),
            Self::NoAccessibleSites => f.write_str("no-accessible-sites"),
            Self::NotPending => f.write_str("not-pending"),
            Self::InvalidSiteIndex => f.write_str("invalid-site-index"),
            Self::InvalidProject => f.write_str("invalid-project"),
            Self::NotConnected => f.write_str("not-connected"),
            Self::SiteMismatch => f.write_str("site-mismatch"),
            Self::InvalidCloudid => f.write_str("invalid-cloudid"),
            Self::SearchPaginationOverflow => f.write_str("search-pagination-overflow"),
            Self::ChangelogOverflow => f.write_str("changelog-overflow"),
            Self::ChangelogBulkOmitsMoved => f.write_str("changelog-bulk-omits-moved"),
            Self::ChangelogBadTimestamp => f.write_str("changelog-bad-timestamp"),
            Self::ChangelogPageShape => f.write_str("changelog-page-shape"),
            Self::ChangelogBulkShape => f.write_str("changelog-bulk-shape"),
            Self::NetworkError { endpoint } => write!(f, "network-error on {endpoint}"),
            Self::HttpStatus { status, endpoint } => write!(f, "http-{status} on {endpoint}"),
            Self::BadJson { endpoint } => write!(f, "bad-json on {endpoint}"),
            // The per-issue changelog drain reports a failed issue by this text, so it carries
            // the wait and the token offer the page words the partial banner from.
            Self::Throttled {
                endpoint,
                retry,
                offer_token,
            } => {
                write!(f, "throttled on {endpoint}")?;
                if let Some(retry) = retry {
                    write!(f, " retry={retry}")?;
                }
                if *offer_token {
                    f.write_str(" offer-token")?;
                }
                Ok(())
            }
            Self::SharedPoolExhausted { endpoint, .. } => {
                write!(f, "shared-pool-exhausted on {endpoint}")
            }
            Self::PaginationStalled { endpoint } => write!(f, "pagination-stalled on {endpoint}"),
        }
    }
}

impl LogDetail for JiraFailure {}

#[cfg(test)]
mod tests;
