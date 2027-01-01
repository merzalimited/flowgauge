use crate::diagnostics::LogDetail;
use serde::Serialize;
use std::fmt;

// Why a coach connect or completion failed, as the page receives it: `{kind, ...context}`. The kind
// is a fixed code and the only context is an HTTP status, so no variant can carry the key, a provider
// body or a header: the `Copy` derive keeps owned text out, because a `String` field would stop it
// compiling. Display is the diagnostics line (`ai connect: <x>`, `ai complete: <x>`); it stays exactly
// the fixed string each failure was before it was typed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum AiFailure {
    UnsupportedProvider,
    EndpointMalformed,
    EndpointInsecure,
    EndpointExtra,
    EndpointNotLocal,
    InvalidModel,
    InvalidKey,
    ClientInit,
    NetworkError,
    BadRequest,
    AuthFailed,
    Forbidden,
    NotFound,
    RateLimited,
    Overloaded,
    HttpStatus { status: u16 },
    BadJson,
    BadBody,
    ServerToolRefused,
    NotConnected,
    Cancelled,
}

impl fmt::Display for AiFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedProvider => f.write_str("unsupported-provider"),
            Self::EndpointMalformed => f.write_str("endpoint-malformed"),
            Self::EndpointInsecure => f.write_str("endpoint-insecure"),
            Self::EndpointExtra => f.write_str("endpoint-extra"),
            Self::EndpointNotLocal => f.write_str("endpoint-not-local"),
            Self::InvalidModel => f.write_str("invalid-model"),
            Self::InvalidKey => f.write_str("invalid-key"),
            Self::ClientInit => f.write_str("client-init"),
            Self::NetworkError => f.write_str("network-error"),
            Self::BadRequest => f.write_str("bad-request"),
            Self::AuthFailed => f.write_str("auth-failed"),
            Self::Forbidden => f.write_str("forbidden"),
            Self::NotFound => f.write_str("not-found"),
            Self::RateLimited => f.write_str("rate-limited"),
            Self::Overloaded => f.write_str("overloaded"),
            Self::HttpStatus { status } => write!(f, "http-{status}"),
            Self::BadJson => f.write_str("bad-json"),
            Self::BadBody => f.write_str("bad-body"),
            Self::ServerToolRefused => f.write_str("server-tool-refused"),
            Self::NotConnected => f.write_str("not-connected"),
            Self::Cancelled => f.write_str("cancelled"),
        }
    }
}

impl LogDetail for AiFailure {}

#[cfg(test)]
mod tests;
