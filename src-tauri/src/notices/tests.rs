use super::{NoticesFailure, NOTICES_FILE};

#[test]
fn bundle_resources_includes_notices_file() {
    let conf_path = concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json");
    let conf: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(conf_path).expect("read tauri.conf.json"))
            .expect("parse tauri.conf.json");
    let resources = conf["bundle"]["resources"]
        .as_array()
        .expect("bundle.resources should be an array");
    assert!(
        resources.iter().any(|r| r.as_str() == Some(NOTICES_FILE)),
        "bundle.resources should contain {NOTICES_FILE}"
    );
}

// The wire object of each failure, as a literal. The match has no wildcard arm, so a new variant
// cannot compile until it has its row.
fn expected(failure: &NoticesFailure) -> serde_json::Value {
    use NoticesFailure as F;
    match failure {
        F::NotFound => serde_json::json!({ "kind": "not-found" }),
        F::OpenFailed => serde_json::json!({ "kind": "open-failed" }),
    }
}

// Every kind the page decodes is pinned: each failure is checked against its row.
#[test]
fn notices_failure_kinds_serialise_as_named_kinds() {
    use NoticesFailure as F;
    for failure in &[F::NotFound, F::OpenFailed] {
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            expected(failure),
            "wire object of {failure:?}"
        );
    }
}
