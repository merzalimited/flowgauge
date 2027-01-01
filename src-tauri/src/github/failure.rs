use crate::diagnostics::LogDetail;
use serde::Serialize;
use std::fmt;

// Why a GitHub sign-in, check or read failed, as the page receives it: `{kind, ...context}`. The kind
// is a fixed code and the context only a status, a reset or retry number parsed from a header, or an
// allowlisted reason, so no variant can carry a token, a body or a header: the `Copy` derive keeps
// owned text out, because a `String` field would stop it compiling. An absent number travels as
// `null`. Display is the diagnostics line and the label a CI permission list keeps as data; it stays
// exactly the fixed string each failure was before it was typed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum GithubFailure {
    ClientInit,
    NetworkError,
    BadJson,
    HttpStatus {
        status: u16,
    },
    AuthRevoked,
    Forbidden,
    AuthExpired,
    // The access token lapsed while a read or check was under way; the sign-in is kept, and the
    // next read renews it.
    AuthLapsed,
    NotConnected,
    Cancelled,
    Superseded,
    NoPending,
    ExpiredCode,
    AccessDenied,
    DeviceFlowConfig {
        reason: DeviceFlowConfigReason,
    },
    // At most one of the two is set: the reset GitHub named, else the wait it named.
    RateLimited {
        reset: Option<u64>,
        retry: Option<u64>,
    },
    BadProjectRef,
    QueryError,
    BadPage,
    InconsistentInventory,
    BadRepositoryRef,
    RepositoryReadCap,
    RepositoryBudgetUnreadable,
    NothingPending,
    PersonalProject,
    ProjectUnreadable,
    ProjectReadBudget {
        reset: Option<u64>,
    },
    RepositoryUnreadable,
    RepositoryIssuesDisabled,
    RepositoryInventoryIncomplete,
    // The database the GitHub caches are in is held by another program, or could not be used.
    SavedDataBusy,
    SavedDataUnreadable,
}

// The documented token-endpoint errors that say the app's registration cannot do device sign-in,
// and the non-expiring token that says the same, each as GitHub or the log spells it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) enum DeviceFlowConfigReason {
    #[serde(rename = "device_flow_disabled")]
    DeviceFlowDisabled,
    #[serde(rename = "incorrect_client_credentials")]
    IncorrectClientCredentials,
    #[serde(rename = "incorrect_device_code")]
    IncorrectDeviceCode,
    #[serde(rename = "unsupported_grant_type")]
    UnsupportedGrantType,
    #[serde(rename = "non-expiring-token")]
    NonExpiringToken,
}

impl fmt::Display for DeviceFlowConfigReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::DeviceFlowDisabled => "device_flow_disabled",
            Self::IncorrectClientCredentials => "incorrect_client_credentials",
            Self::IncorrectDeviceCode => "incorrect_device_code",
            Self::UnsupportedGrantType => "unsupported_grant_type",
            Self::NonExpiringToken => "non-expiring-token",
        })
    }
}

impl fmt::Display for GithubFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ClientInit => f.write_str("client-init"),
            Self::NetworkError => f.write_str("network-error"),
            Self::BadJson => f.write_str("bad-json"),
            Self::HttpStatus { status } => write!(f, "http-{status}"),
            Self::AuthRevoked => f.write_str("auth-revoked"),
            Self::Forbidden => f.write_str("forbidden"),
            Self::AuthExpired => f.write_str("auth-expired"),
            Self::AuthLapsed => f.write_str("auth-lapsed"),
            Self::NotConnected => f.write_str("not-connected"),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Superseded => f.write_str("superseded"),
            Self::NoPending => f.write_str("no-pending"),
            Self::ExpiredCode => f.write_str("expired-code"),
            Self::AccessDenied => f.write_str("access-denied"),
            Self::DeviceFlowConfig { reason } => write!(f, "device-flow-config:{reason}"),
            Self::RateLimited {
                reset: Some(reset), ..
            } => write!(f, "rate-limited reset={reset}"),
            Self::RateLimited {
                retry: Some(retry), ..
            } => write!(f, "rate-limited retry={retry}"),
            Self::RateLimited { .. } => f.write_str("rate-limited"),
            Self::BadProjectRef => f.write_str("bad-project-ref"),
            Self::QueryError => f.write_str("query-error"),
            Self::BadPage => f.write_str("bad-page"),
            Self::InconsistentInventory => f.write_str("inconsistent-inventory"),
            Self::BadRepositoryRef => f.write_str("bad-repository-ref"),
            Self::RepositoryReadCap => f.write_str("repository-read-cap"),
            Self::RepositoryBudgetUnreadable => f.write_str("repository-budget-unreadable"),
            Self::NothingPending => f.write_str("nothing-pending"),
            Self::PersonalProject => f.write_str("personal-project:move-to-organisation"),
            Self::ProjectUnreadable => {
                f.write_str("project-unreadable:check-installation-and-access")
            }
            Self::ProjectReadBudget { reset: Some(reset) } => {
                write!(f, "project-read-budget reset={reset}")
            }
            Self::ProjectReadBudget { reset: None } => f.write_str("project-read-budget"),
            Self::RepositoryUnreadable => {
                f.write_str("repository-unreadable:check-installation-and-access")
            }
            Self::RepositoryIssuesDisabled => {
                f.write_str("repository-issues-disabled:choose-another-repository")
            }
            Self::RepositoryInventoryIncomplete => {
                f.write_str("repository-inventory-incomplete:choose-another-installation")
            }
            Self::SavedDataBusy => f.write_str("saved-data-busy"),
            Self::SavedDataUnreadable => f.write_str("saved-data-unreadable"),
        }
    }
}

impl LogDetail for GithubFailure {}

#[cfg(test)]
mod tests;
