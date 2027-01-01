use super::*;
use crate::diagnostics::result_detail;
use serde_json::json;

// The wire object and the logged text of each failure, as literals. The match has no wildcard arm,
// so a new variant, or a new shape of one, cannot compile until it has its row.
fn expected(failure: GithubFailure) -> (serde_json::Value, &'static str) {
    use DeviceFlowConfigReason as Reason;
    use GithubFailure as F;
    match failure {
        F::ClientInit => (json!({ "kind": "client-init" }), "client-init"),
        F::NetworkError => (json!({ "kind": "network-error" }), "network-error"),
        F::BadJson => (json!({ "kind": "bad-json" }), "bad-json"),
        F::HttpStatus { .. } => (json!({ "kind": "http-status", "status": 404 }), "http-404"),
        F::AuthRevoked => (json!({ "kind": "auth-revoked" }), "auth-revoked"),
        F::Forbidden => (json!({ "kind": "forbidden" }), "forbidden"),
        F::AuthExpired => (json!({ "kind": "auth-expired" }), "auth-expired"),
        F::AuthLapsed => (json!({ "kind": "auth-lapsed" }), "auth-lapsed"),
        F::NotConnected => (json!({ "kind": "not-connected" }), "not-connected"),
        F::Cancelled => (json!({ "kind": "cancelled" }), "cancelled"),
        F::Superseded => (json!({ "kind": "superseded" }), "superseded"),
        F::NoPending => (json!({ "kind": "no-pending" }), "no-pending"),
        F::ExpiredCode => (json!({ "kind": "expired-code" }), "expired-code"),
        F::AccessDenied => (json!({ "kind": "access-denied" }), "access-denied"),
        F::DeviceFlowConfig {
            reason: Reason::DeviceFlowDisabled,
        } => (
            json!({ "kind": "device-flow-config", "reason": "device_flow_disabled" }),
            "device-flow-config:device_flow_disabled",
        ),
        F::DeviceFlowConfig {
            reason: Reason::IncorrectClientCredentials,
        } => (
            json!({ "kind": "device-flow-config", "reason": "incorrect_client_credentials" }),
            "device-flow-config:incorrect_client_credentials",
        ),
        F::DeviceFlowConfig {
            reason: Reason::IncorrectDeviceCode,
        } => (
            json!({ "kind": "device-flow-config", "reason": "incorrect_device_code" }),
            "device-flow-config:incorrect_device_code",
        ),
        F::DeviceFlowConfig {
            reason: Reason::UnsupportedGrantType,
        } => (
            json!({ "kind": "device-flow-config", "reason": "unsupported_grant_type" }),
            "device-flow-config:unsupported_grant_type",
        ),
        F::DeviceFlowConfig {
            reason: Reason::NonExpiringToken,
        } => (
            json!({ "kind": "device-flow-config", "reason": "non-expiring-token" }),
            "device-flow-config:non-expiring-token",
        ),
        // No read sets both; were one to, the reset is the one the line names.
        F::RateLimited {
            reset: Some(_),
            retry: Some(_),
        } => (
            json!({ "kind": "rate-limited", "reset": 1893456000_u64, "retry": 30 }),
            "rate-limited reset=1893456000",
        ),
        F::RateLimited {
            reset: Some(_),
            retry: None,
        } => (
            json!({ "kind": "rate-limited", "reset": 1893456000_u64, "retry": null }),
            "rate-limited reset=1893456000",
        ),
        F::RateLimited {
            reset: None,
            retry: Some(_),
        } => (
            json!({ "kind": "rate-limited", "reset": null, "retry": 30 }),
            "rate-limited retry=30",
        ),
        F::RateLimited {
            reset: None,
            retry: None,
        } => (
            json!({ "kind": "rate-limited", "reset": null, "retry": null }),
            "rate-limited",
        ),
        F::BadProjectRef => (json!({ "kind": "bad-project-ref" }), "bad-project-ref"),
        F::QueryError => (json!({ "kind": "query-error" }), "query-error"),
        F::BadPage => (json!({ "kind": "bad-page" }), "bad-page"),
        F::InconsistentInventory => (
            json!({ "kind": "inconsistent-inventory" }),
            "inconsistent-inventory",
        ),
        F::BadRepositoryRef => (
            json!({ "kind": "bad-repository-ref" }),
            "bad-repository-ref",
        ),
        F::RepositoryReadCap => (
            json!({ "kind": "repository-read-cap" }),
            "repository-read-cap",
        ),
        F::RepositoryBudgetUnreadable => (
            json!({ "kind": "repository-budget-unreadable" }),
            "repository-budget-unreadable",
        ),
        F::NothingPending => (json!({ "kind": "nothing-pending" }), "nothing-pending"),
        F::PersonalProject => (
            json!({ "kind": "personal-project" }),
            "personal-project:move-to-organisation",
        ),
        F::ProjectUnreadable => (
            json!({ "kind": "project-unreadable" }),
            "project-unreadable:check-installation-and-access",
        ),
        F::ProjectReadBudget { reset: Some(_) } => (
            json!({ "kind": "project-read-budget", "reset": 1893499200_u64 }),
            "project-read-budget reset=1893499200",
        ),
        F::ProjectReadBudget { reset: None } => (
            json!({ "kind": "project-read-budget", "reset": null }),
            "project-read-budget",
        ),
        F::RepositoryUnreadable => (
            json!({ "kind": "repository-unreadable" }),
            "repository-unreadable:check-installation-and-access",
        ),
        F::RepositoryIssuesDisabled => (
            json!({ "kind": "repository-issues-disabled" }),
            "repository-issues-disabled:choose-another-repository",
        ),
        F::RepositoryInventoryIncomplete => (
            json!({ "kind": "repository-inventory-incomplete" }),
            "repository-inventory-incomplete:choose-another-installation",
        ),
        F::SavedDataBusy => (json!({ "kind": "saved-data-busy" }), "saved-data-busy"),
        F::SavedDataUnreadable => (
            json!({ "kind": "saved-data-unreadable" }),
            "saved-data-unreadable",
        ),
    }
}

// Every kind the page decodes and every diagnostics line a tester copies is pinned: each failure
// is checked against its row.
#[test]
fn every_github_kind_serialises_and_logs_as_pinned() {
    use DeviceFlowConfigReason as Reason;
    use GithubFailure as F;
    let failures = [
        F::ClientInit,
        F::NetworkError,
        F::BadJson,
        F::HttpStatus { status: 404 },
        F::AuthRevoked,
        F::Forbidden,
        F::AuthExpired,
        F::AuthLapsed,
        F::NotConnected,
        F::Cancelled,
        F::Superseded,
        F::NoPending,
        F::ExpiredCode,
        F::AccessDenied,
        F::DeviceFlowConfig {
            reason: Reason::DeviceFlowDisabled,
        },
        F::DeviceFlowConfig {
            reason: Reason::IncorrectClientCredentials,
        },
        F::DeviceFlowConfig {
            reason: Reason::IncorrectDeviceCode,
        },
        F::DeviceFlowConfig {
            reason: Reason::UnsupportedGrantType,
        },
        F::DeviceFlowConfig {
            reason: Reason::NonExpiringToken,
        },
        F::RateLimited {
            reset: Some(1893456000),
            retry: Some(30),
        },
        F::RateLimited {
            reset: Some(1893456000),
            retry: None,
        },
        F::RateLimited {
            reset: None,
            retry: Some(30),
        },
        F::RateLimited {
            reset: None,
            retry: None,
        },
        F::BadProjectRef,
        F::QueryError,
        F::BadPage,
        F::InconsistentInventory,
        F::BadRepositoryRef,
        F::RepositoryReadCap,
        F::RepositoryBudgetUnreadable,
        F::NothingPending,
        F::PersonalProject,
        F::ProjectUnreadable,
        F::ProjectReadBudget {
            reset: Some(1893499200),
        },
        F::ProjectReadBudget { reset: None },
        F::RepositoryUnreadable,
        F::RepositoryIssuesDisabled,
        F::RepositoryInventoryIncomplete,
        F::SavedDataBusy,
        F::SavedDataUnreadable,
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
