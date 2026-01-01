use serde::Serialize;
use tauri::{Manager, Runtime};

// ── DIAGNOSTIC LOG (desktop-only observability) ─────────────────────────────────
// A rotating local log of what the live connector DID — operation · outcome · counts ·
// timings · error-kind — for voluntary tester hand-off via the page's "Copy diagnostics"
// button (jira_diagnostics, below). ZERO
// telemetry, NO auto-beacon — an offline "nothing leaves the machine" app can't phone home,
// so nothing here is ever uploaded; the user chooses to share the file.

const LOG_FILE_NAME: &str = "flowgauge";
// Tail cap for jira_diagnostics: return the most-recent slice so a long-lived log can't blow the
// IPC payload. 64 KiB is many hundreds of lines — ample context for a tester report.
pub(crate) const DIAGNOSTICS_TAIL_BYTES: usize = 64 * 1024;

// One log line: an operation label + a safe detail (omitted when empty). Pure → unit-tested.
pub(crate) fn event_line(op: &str, detail: &str) -> String {
    if detail.is_empty() {
        op.to_string()
    } else {
        format!("{op}: {detail}")
    }
}

// The log redaction boundary: `result_detail` logs an error's Display text, so the trait refuses foreign
// error types directly: it has no impl for them, and a foreign error whose Display carries a URL cannot be
// logged. The `String` impl relies on every `String` error at the call sites being a fixed label (never
// `e.to_string()` of a foreign error), which review checks.
pub(crate) trait LogDetail: std::fmt::Display {}

impl LogDetail for String {}

// Reduce a command Result to a SAFE log detail: "ok" on success, else the error text (which is
// already an endpoint-label/kind only — see get_json). Never touches the Ok payload. Pure.
pub(crate) fn result_detail<T, E: LogDetail>(r: &Result<T, E>) -> String {
    match r {
        Ok(_) => "ok".to_string(),
        Err(e) => e.to_string(),
    }
}

// Return the last `cap` bytes of `s`, advanced to the next char boundary so the slice is always
// valid UTF-8 (logs are ~ASCII, but a multi-byte display name in a status string must not panic
// the read). Pure → unit-tested.
pub(crate) fn tail_str(s: &str, cap: usize) -> String {
    if s.len() <= cap {
        return s.to_string();
    }
    let mut start = s.len() - cap;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

// The tauri-plugin-log instance: a SIZE-ROTATED file in the OS app-log dir. RotationStrategy::KeepOne
// means that when the file crosses max_file_size the plugin DELETES it and starts fresh — it keeps NO
// rolled copy (the crate's `KeepOne => fs::remove_file(path)`), so the log is hard-bounded at ~512 KB
// and can never grow unbounded on a perpetual-license desktop install. A connect+pull session logs
// only tens of lines, so the cap is effectively never reached and recent operations stay present;
// jira_diagnostics reads this single current file. Stdout is added only in debug builds (a release
// binary writes the file only). Info level — the jira.rs seams log at info. Registered in main.rs.
pub fn log_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri_plugin_log::{Builder, RotationStrategy, Target, TargetKind};
    #[allow(unused_mut)]
    // only the debug-only Stdout target below reassigns it; a release build would warn
    let mut builder = Builder::new()
        .level(log::LevelFilter::Info)
        // 512 KB per file (literal so it coerces to the builder's integer type without a typed const).
        .max_file_size(512_000)
        .rotation_strategy(RotationStrategy::KeepOne)
        .target(Target::new(TargetKind::LogDir {
            file_name: Some(LOG_FILE_NAME.to_string()),
        }));
    #[cfg(debug_assertions)]
    {
        builder = builder.target(Target::new(TargetKind::Stdout));
    }
    builder.build()
}

// Return the recent tail of the diagnostic log for the page's "Copy diagnostics" button. Reads the
// CURRENT rotating file from the app-log dir and returns its last DIAGNOSTICS_TAIL_BYTES. Carries
// NO token/PII by construction (see the redaction invariant in jira/pull.rs) — it only ever read what the
// safe line builders wrote. Distinct failure kinds keep "no dir" vs "no file" diagnosable. Sync: a
// small local file read, no network, no session.
#[tauri::command]
pub fn jira_diagnostics<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<String, DiagnosticsFailure> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|_| DiagnosticsFailure::NoLogDir)?;
    read_log_tail(&dir)
}

// Split out so a test can call it on a scratch folder.
fn read_log_tail(dir: &std::path::Path) -> Result<String, DiagnosticsFailure> {
    let path = dir.join(format!("{LOG_FILE_NAME}.log"));
    let data = std::fs::read_to_string(&path).map_err(|_| DiagnosticsFailure::NoLog)?;
    Ok(tail_str(&data, DIAGNOSTICS_TAIL_BYTES))
}

// Why a diagnostics read failed, as the page receives it: `{kind}`. The page flashes the same
// message for either kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum DiagnosticsFailure {
    NoLogDir,
    NoLog,
}

#[cfg(test)]
mod tests;
