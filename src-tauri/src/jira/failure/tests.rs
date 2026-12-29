use super::*;
use crate::diagnostics::result_detail;
use serde_json::json;

// The wire object and the logged text of each variant, as literals, with a row for a known and an
// absent value where a variant carries an optional field. The match has no wildcard arm, so a new
// variant cannot compile until it has its row.
fn expected(failure: JiraFailure) -> (serde_json::Value, &'static str) {
    match failure {
        JiraFailure::InvalidSite => (json!({ "kind": "invalid-site" }), "invalid-site"),
        JiraFailure::InvalidCredential => (
            json!({ "kind": "invalid-credential" }),
            "invalid-credential",
        ),
        JiraFailure::ClientInit => (json!({ "kind": "client-init" }), "client-init"),
        JiraFailure::BadUrl => (json!({ "kind": "bad-url" }), "bad-url"),
        JiraFailure::AuthFailed => (json!({ "kind": "auth-failed" }), "auth-failed"),
        JiraFailure::Forbidden => (json!({ "kind": "forbidden" }), "forbidden"),
        JiraFailure::Cancelled => (json!({ "kind": "cancelled" }), "cancelled"),
        JiraFailure::Superseded => (json!({ "kind": "superseded" }), "superseded"),
        JiraFailure::StorageUnconfigured => (
            json!({ "kind": "storage-unconfigured" }),
            "storage-unconfigured",
        ),
        JiraFailure::StorageBlockFailed => (
            json!({ "kind": "storage-block-failed" }),
            "storage-block-failed",
        ),
        JiraFailure::OauthRenewalAuthFailed => (
            json!({ "kind": "oauth-renewal-auth-failed" }),
            "oauth-renewal-auth-failed",
        ),
        JiraFailure::OauthRenewalNetwork => (
            json!({ "kind": "oauth-renewal-network" }),
            "oauth-renewal-network",
        ),
        JiraFailure::OauthRenewalUnavailable => (
            json!({ "kind": "oauth-renewal-unavailable" }),
            "oauth-renewal-unavailable",
        ),
        JiraFailure::OauthNotConfigured => (
            json!({ "kind": "oauth-not-configured" }),
            "oauth-not-configured",
        ),
        JiraFailure::RngFailed => (json!({ "kind": "rng-failed" }), "rng-failed"),
        JiraFailure::PortInUse => (json!({ "kind": "port-in-use" }), "port-in-use"),
        JiraFailure::BrowserOpenFailed => (
            json!({ "kind": "browser-open-failed" }),
            "browser-open-failed",
        ),
        JiraFailure::LoopbackListen => (json!({ "kind": "loopback-listen" }), "loopback-listen"),
        JiraFailure::LoopbackAccept => (json!({ "kind": "loopback-accept" }), "loopback-accept"),
        JiraFailure::CallbackTimeout => (json!({ "kind": "callback-timeout" }), "callback-timeout"),
        JiraFailure::CallbackJoin => (json!({ "kind": "callback-join" }), "callback-join"),
        JiraFailure::ConsentDenied => (json!({ "kind": "consent-denied" }), "consent-denied"),
        JiraFailure::AuthorizeFailed => (json!({ "kind": "authorize-failed" }), "authorize-failed"),
        JiraFailure::TokenSwapNetwork => (
            json!({ "kind": "token-swap-network" }),
            "token-swap-network",
        ),
        JiraFailure::TokenSwapFailed => {
            (json!({ "kind": "token-swap-failed" }), "token-swap-failed")
        }
        JiraFailure::TokenSwapBadjson => (
            json!({ "kind": "token-swap-badjson" }),
            "token-swap-badjson",
        ),
        JiraFailure::TokenSwapRateLimitedRelay => (
            json!({ "kind": "token-swap-rate-limited-relay" }),
            "token-swap-rate-limited-relay",
        ),
        JiraFailure::TokenSwapRateLimitedAtlassian => (
            json!({ "kind": "token-swap-rate-limited-atlassian" }),
            "token-swap-rate-limited-atlassian",
        ),
        JiraFailure::TokenSwapRateLimitedUnknown => (
            json!({ "kind": "token-swap-rate-limited-unknown" }),
            "token-swap-rate-limited-unknown",
        ),
        JiraFailure::NoAccessToken => (json!({ "kind": "no-access-token" }), "no-access-token"),
        JiraFailure::NoAccessibleSites => (
            json!({ "kind": "no-accessible-sites" }),
            "no-accessible-sites",
        ),
        JiraFailure::NotPending => (json!({ "kind": "not-pending" }), "not-pending"),
        JiraFailure::InvalidSiteIndex => (
            json!({ "kind": "invalid-site-index" }),
            "invalid-site-index",
        ),
        JiraFailure::InvalidProject => (json!({ "kind": "invalid-project" }), "invalid-project"),
        JiraFailure::NotConnected => (json!({ "kind": "not-connected" }), "not-connected"),
        JiraFailure::SiteMismatch => (json!({ "kind": "site-mismatch" }), "site-mismatch"),
        JiraFailure::InvalidCloudid => (json!({ "kind": "invalid-cloudid" }), "invalid-cloudid"),
        JiraFailure::SearchPaginationOverflow => (
            json!({ "kind": "search-pagination-overflow" }),
            "search-pagination-overflow",
        ),
        JiraFailure::ChangelogOverflow => (
            json!({ "kind": "changelog-overflow" }),
            "changelog-overflow",
        ),
        JiraFailure::ChangelogBulkOmitsMoved => (
            json!({ "kind": "changelog-bulk-omits-moved" }),
            "changelog-bulk-omits-moved",
        ),
        JiraFailure::ChangelogBadTimestamp => (
            json!({ "kind": "changelog-bad-timestamp" }),
            "changelog-bad-timestamp",
        ),
        JiraFailure::ChangelogPageShape => (
            json!({ "kind": "changelog-page-shape" }),
            "changelog-page-shape",
        ),
        JiraFailure::ChangelogBulkShape => (
            json!({ "kind": "changelog-bulk-shape" }),
            "changelog-bulk-shape",
        ),
        JiraFailure::NetworkError { .. } => (
            json!({ "kind": "network-error", "endpoint": "/myself" }),
            "network-error on /myself",
        ),
        JiraFailure::HttpStatus { .. } => (
            json!({ "kind": "http-status", "status": 404, "endpoint": "/accessible-resources" }),
            "http-404 on /accessible-resources",
        ),
        JiraFailure::BadJson { .. } => (
            json!({ "kind": "bad-json", "endpoint": "/myself" }),
            "bad-json on /myself",
        ),
        JiraFailure::Throttled {
            retry: Some(_),
            offer_token: true,
            ..
        } => (
            json!({ "kind": "throttled", "endpoint": "/myself", "retry": 120, "offer_token": true }),
            "throttled on /myself retry=120 offer-token",
        ),
        JiraFailure::Throttled {
            retry: Some(_),
            offer_token: false,
            ..
        } => (
            json!({ "kind": "throttled", "endpoint": "/changelog", "retry": 30, "offer_token": false }),
            "throttled on /changelog retry=30",
        ),
        JiraFailure::Throttled {
            retry: None,
            offer_token: true,
            ..
        } => (
            json!({ "kind": "throttled", "endpoint": "/myself", "retry": null, "offer_token": true }),
            "throttled on /myself offer-token",
        ),
        JiraFailure::Throttled {
            retry: None,
            offer_token: false,
            ..
        } => (
            json!({ "kind": "throttled", "endpoint": "/changelog", "retry": null, "offer_token": false }),
            "throttled on /changelog",
        ),
        JiraFailure::SharedPoolExhausted { reset: Some(_), .. } => (
            json!({ "kind": "shared-pool-exhausted", "endpoint": "/search/jql", "reset": 1200 }),
            "shared-pool-exhausted on /search/jql",
        ),
        JiraFailure::SharedPoolExhausted { reset: None, .. } => (
            json!({ "kind": "shared-pool-exhausted", "endpoint": "/changelog", "reset": null }),
            "shared-pool-exhausted on /changelog",
        ),
        JiraFailure::PaginationStalled { .. } => (
            json!({ "kind": "pagination-stalled", "endpoint": "/search/jql" }),
            "pagination-stalled on /search/jql",
        ),
    }
}

// Every kind the page decodes and every diagnostics line a tester copies is pinned: each variant is
// checked against its row.
#[test]
fn every_kind_serialises_and_logs_as_pinned() {
    let failures = [
        JiraFailure::InvalidSite,
        JiraFailure::InvalidCredential,
        JiraFailure::ClientInit,
        JiraFailure::BadUrl,
        JiraFailure::AuthFailed,
        JiraFailure::Forbidden,
        JiraFailure::Cancelled,
        JiraFailure::Superseded,
        JiraFailure::StorageUnconfigured,
        JiraFailure::StorageBlockFailed,
        JiraFailure::OauthRenewalAuthFailed,
        JiraFailure::OauthRenewalNetwork,
        JiraFailure::OauthRenewalUnavailable,
        JiraFailure::OauthNotConfigured,
        JiraFailure::RngFailed,
        JiraFailure::PortInUse,
        JiraFailure::BrowserOpenFailed,
        JiraFailure::LoopbackListen,
        JiraFailure::LoopbackAccept,
        JiraFailure::CallbackTimeout,
        JiraFailure::CallbackJoin,
        JiraFailure::ConsentDenied,
        JiraFailure::AuthorizeFailed,
        JiraFailure::TokenSwapNetwork,
        JiraFailure::TokenSwapFailed,
        JiraFailure::TokenSwapBadjson,
        JiraFailure::TokenSwapRateLimitedRelay,
        JiraFailure::TokenSwapRateLimitedAtlassian,
        JiraFailure::TokenSwapRateLimitedUnknown,
        JiraFailure::NoAccessToken,
        JiraFailure::NoAccessibleSites,
        JiraFailure::NotPending,
        JiraFailure::InvalidSiteIndex,
        JiraFailure::InvalidProject,
        JiraFailure::NotConnected,
        JiraFailure::SiteMismatch,
        JiraFailure::InvalidCloudid,
        JiraFailure::SearchPaginationOverflow,
        JiraFailure::ChangelogOverflow,
        JiraFailure::ChangelogBulkOmitsMoved,
        JiraFailure::ChangelogBadTimestamp,
        JiraFailure::ChangelogPageShape,
        JiraFailure::ChangelogBulkShape,
        JiraFailure::NetworkError {
            endpoint: "/myself",
        },
        JiraFailure::HttpStatus {
            status: 404,
            endpoint: "/accessible-resources",
        },
        JiraFailure::BadJson {
            endpoint: "/myself",
        },
        JiraFailure::Throttled {
            endpoint: "/myself",
            retry: Some(120),
            offer_token: true,
        },
        JiraFailure::Throttled {
            endpoint: "/changelog",
            retry: Some(30),
            offer_token: false,
        },
        JiraFailure::Throttled {
            endpoint: "/myself",
            retry: None,
            offer_token: true,
        },
        JiraFailure::Throttled {
            endpoint: "/changelog",
            retry: None,
            offer_token: false,
        },
        JiraFailure::SharedPoolExhausted {
            endpoint: "/search/jql",
            reset: Some(1200),
        },
        JiraFailure::SharedPoolExhausted {
            endpoint: "/changelog",
            reset: None,
        },
        JiraFailure::PaginationStalled {
            endpoint: "/search/jql",
        },
    ];
    for failure in failures {
        let (wire, logged) = expected(failure);
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            wire,
            "wire object of {logged}"
        );
        assert_eq!(
            result_detail(&Err::<(), _>(failure)),
            logged,
            "diagnostics line of {logged}"
        );
    }
}
