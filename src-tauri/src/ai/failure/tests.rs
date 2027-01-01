use super::*;
use crate::diagnostics::result_detail;
use serde_json::json;

// The wire object and the logged text of each failure, as literals. The match has no wildcard arm,
// so a new variant, or a new shape of one, cannot compile until it has its row.
fn expected(failure: AiFailure) -> (serde_json::Value, &'static str) {
    use AiFailure as F;
    match failure {
        F::UnsupportedProvider => (
            json!({ "kind": "unsupported-provider" }),
            "unsupported-provider",
        ),
        F::EndpointMalformed => (
            json!({ "kind": "endpoint-malformed" }),
            "endpoint-malformed",
        ),
        F::EndpointInsecure => (json!({ "kind": "endpoint-insecure" }), "endpoint-insecure"),
        F::EndpointExtra => (json!({ "kind": "endpoint-extra" }), "endpoint-extra"),
        F::EndpointNotLocal => (
            json!({ "kind": "endpoint-not-local" }),
            "endpoint-not-local",
        ),
        F::InvalidModel => (json!({ "kind": "invalid-model" }), "invalid-model"),
        F::InvalidKey => (json!({ "kind": "invalid-key" }), "invalid-key"),
        F::ClientInit => (json!({ "kind": "client-init" }), "client-init"),
        F::NetworkError => (json!({ "kind": "network-error" }), "network-error"),
        F::BadRequest => (json!({ "kind": "bad-request" }), "bad-request"),
        F::AuthFailed => (json!({ "kind": "auth-failed" }), "auth-failed"),
        F::Forbidden => (json!({ "kind": "forbidden" }), "forbidden"),
        F::NotFound => (json!({ "kind": "not-found" }), "not-found"),
        F::RateLimited => (json!({ "kind": "rate-limited" }), "rate-limited"),
        F::Overloaded => (json!({ "kind": "overloaded" }), "overloaded"),
        F::HttpStatus { .. } => (json!({ "kind": "http-status", "status": 302 }), "http-302"),
        F::BadJson => (json!({ "kind": "bad-json" }), "bad-json"),
        F::BadBody => (json!({ "kind": "bad-body" }), "bad-body"),
        F::ServerToolRefused => (
            json!({ "kind": "server-tool-refused" }),
            "server-tool-refused",
        ),
        F::NotConnected => (json!({ "kind": "not-connected" }), "not-connected"),
        F::Cancelled => (json!({ "kind": "cancelled" }), "cancelled"),
    }
}

// Every kind the page decodes and every diagnostics line a tester copies is pinned: each failure
// is checked against its row.
#[test]
fn every_ai_kind_serialises_and_logs_as_pinned() {
    use AiFailure as F;
    let failures = [
        F::UnsupportedProvider,
        F::EndpointMalformed,
        F::EndpointInsecure,
        F::EndpointExtra,
        F::EndpointNotLocal,
        F::InvalidModel,
        F::InvalidKey,
        F::ClientInit,
        F::NetworkError,
        F::BadRequest,
        F::AuthFailed,
        F::Forbidden,
        F::NotFound,
        F::RateLimited,
        F::Overloaded,
        F::HttpStatus { status: 302 },
        F::BadJson,
        F::BadBody,
        F::ServerToolRefused,
        F::NotConnected,
        F::Cancelled,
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
