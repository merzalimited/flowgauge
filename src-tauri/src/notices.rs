use serde::Serialize;

// Filename of the cargo-about-generated Rust dependency notices, staged as a Tauri bundle
// `resources` entry (tauri.conf.json) so it ships as a real file in Resources/, not a
// webview-served asset (build.rs's staged_files() is a different mechanism, for the frontend).
// Bound to ONE const so the command and its test can never drift apart.
const NOTICES_FILE: &str = "THIRD-PARTY-RUST-LICENSES.txt";

// Opens the bundled Rust dependency notices in the OS default viewer. Resolved via the Tauri
// resource dir (not staged_files — see the module banner) and opened FROM RUST via
// tauri-plugin-opener, exactly like the OAuth consent URL in jira/oauth.rs — no webview IPC, so no
// capability/permission entry is needed. Never unwrap/expect here: a panic in a Tauri command
// kills the webview, so both failure points return a named kind instead.
#[tauri::command]
pub fn open_third_party_notices(app: tauri::AppHandle) -> Result<(), NoticesFailure> {
    use tauri::path::BaseDirectory;
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;

    let path = app
        .path()
        .resolve(NOTICES_FILE, BaseDirectory::Resource)
        .map_err(|_| NoticesFailure::NotFound)?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|_| NoticesFailure::OpenFailed)
}

// Why opening the notices failed, as the page receives it: `{kind}`. The page shows the same
// sentence for either kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum NoticesFailure {
    NotFound,
    OpenFailed,
}

// Mutation-proof: bound to NOTICES_FILE (the same const open_third_party_notices resolves
// against), so removing the `resources` entry from tauri.conf.json — or renaming the file in
// the const without updating the config — makes this go red.
#[cfg(test)]
mod tests;
