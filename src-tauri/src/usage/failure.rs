use serde::Serialize;

// Why a usage command failed, as the page receives it: `{kind, ...context}`. The page picks its wording
// by kind. `error` is the `io::ErrorKind` Debug name, or `NotAFile` for a delete's entry that is not a
// regular file, `schema` the file's or store's format number, `check` the comparison a migration
// failed, `claude`, `codex` and `antigravity` the three folders a regenerate looked in, and `file` the
// file a delete stopped at, with `removed` those it removed before it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum UsageFailure {
    Busy,
    Io {
        error: String,
    },
    NoUsageFile,
    Cancelled,
    UsageFileCorrupt,
    UsageFileSchema {
        schema: u32,
    },
    UsageFoldersMissing {
        claude: String,
        codex: String,
        antigravity: String,
    },
    NotStarted,
    DeleteInForce,
    UsageMigrationMismatch {
        check: MigrationCheck,
    },
    UsageStoreCorrupt,
    UsageStoreSchema {
        schema: u32,
    },
    ExportTargetReserved,
    RecordingPaused,
    UsageDeleteFailed {
        file: String,
        error: String,
        removed: Vec<String>,
    },
    UsageMigrationPending,
    NothingSelected,
    UsageChanged,
}

// The comparison between `usage.jsonl` and the store it was migrated into that failed first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MigrationCheck {
    Bytes,
    Tokens,
    Cost,
    Rows,
    Allowance,
    Turns,
}

#[cfg(test)]
mod tests;
