use super::*;
use serde_json::json;

// The wire object of each failure, as a literal. The match has no wildcard arm, so a new variant,
// or a new shape of one, cannot compile until it has its row.
fn expected(failure: &UsageFailure) -> serde_json::Value {
    use UsageFailure as F;
    match failure {
        F::Busy => json!({ "kind": "busy" }),
        F::Io { .. } => json!({ "kind": "io", "error": "PermissionDenied" }),
        F::NoUsageFile => json!({ "kind": "no-usage-file" }),
        F::Cancelled => json!({ "kind": "cancelled" }),
        F::UsageFileCorrupt => json!({ "kind": "usage-file-corrupt" }),
        F::UsageFileSchema { .. } => json!({ "kind": "usage-file-schema", "schema": 9 }),
        F::UsageFoldersMissing { .. } => json!({
            "kind": "usage-folders-missing",
            "claude": "/home/a/.claude",
            "codex": "/home/a/.codex",
            "antigravity": "/home/a/.gemini/antigravity-cli"
        }),
        F::NotStarted => json!({ "kind": "not-started" }),
        F::DeleteInForce => json!({ "kind": "delete-in-force" }),
        F::UsageMigrationMismatch { .. } => {
            json!({ "kind": "usage-migration-mismatch", "check": "cost" })
        }
        F::UsageStoreCorrupt => json!({ "kind": "usage-store-corrupt" }),
        F::UsageStoreSchema { .. } => json!({ "kind": "usage-store-schema", "schema": 2 }),
        F::ExportTargetReserved => json!({ "kind": "export-target-reserved" }),
        F::RecordingPaused => json!({ "kind": "recording-paused" }),
        F::UsageDeleteFailed { .. } => json!({
            "kind": "usage-delete-failed",
            "file": "usage.sqlite3-wal",
            "error": "PermissionDenied",
            "removed": ["usage.sqlite3"]
        }),
        F::UsageMigrationPending => json!({ "kind": "usage-migration-pending" }),
        F::NothingSelected => json!({ "kind": "nothing-selected" }),
        F::UsageChanged => json!({ "kind": "usage-changed" }),
    }
}

// Every kind the page decodes is pinned: each failure is checked against its row.
#[test]
fn usage_failure_kinds_serialise_as_named_kinds() {
    use UsageFailure as F;
    let failures = [
        F::Busy,
        F::Io {
            error: "PermissionDenied".to_string(),
        },
        F::NoUsageFile,
        F::Cancelled,
        F::UsageFileCorrupt,
        F::UsageFileSchema { schema: 9 },
        F::UsageFoldersMissing {
            claude: "/home/a/.claude".to_string(),
            codex: "/home/a/.codex".to_string(),
            antigravity: "/home/a/.gemini/antigravity-cli".to_string(),
        },
        F::NotStarted,
        F::DeleteInForce,
        F::UsageMigrationMismatch {
            check: MigrationCheck::Cost,
        },
        F::UsageStoreCorrupt,
        F::UsageStoreSchema { schema: 2 },
        F::ExportTargetReserved,
        F::RecordingPaused,
        F::UsageDeleteFailed {
            file: "usage.sqlite3-wal".to_string(),
            error: "PermissionDenied".to_string(),
            removed: vec!["usage.sqlite3".to_string()],
        },
        F::UsageMigrationPending,
        F::NothingSelected,
        F::UsageChanged,
    ];
    for failure in &failures {
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            expected(failure),
            "wire object of {failure:?}"
        );
    }
}
