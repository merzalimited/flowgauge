// Mutations for the saved data: move its call into the path argument of `with_owned_session`; move it
// after `configure_persistence`.
#[test]
fn only_the_session_owner_launches_usage_telemetry() {
    let main_body = include_str!("main.rs")
        .split_once("fn main() {")
        .expect("fn main is present")
        .1
        .split_once("\n}\n")
        .expect("fn main ends")
        .0;
    let (before_ownership, owned_and_after) = main_body
        .split_once(".setup(|app| {")
        .expect("setup closure is present")
        .1
        .split_once("desktop_instance::with_owned_session(")
        .expect("setup establishes session ownership");
    let owned_path = owned_and_after
        .split_once("match started")
        .expect("setup matches the ownership result")
        .0;
    assert!(
        !before_ownership.contains("launch_telemetry"),
        "usage telemetry must not start before session ownership is established"
    );
    assert!(
        owned_path.contains("usage::launch_telemetry(app.handle());"),
        "the owned-session path must start usage telemetry"
    );
    assert_eq!(main_body.matches("launch_telemetry").count(), 1);

    let before_sign_ins = owned_path
        .split_once(
            "|owner, block_path, github_block_path| -> Result<(), Box<dyn std::error::Error>> {",
        )
        .expect("the owned-session closure opens")
        .1
        .split_once("configure_persistence")
        .expect("the owned session configures the saved sign-ins")
        .0;
    assert!(
        before_sign_ins.contains("github::start_saved_data(app.handle());"),
        "the owned session must open the saved GitHub data before it configures a saved sign-in"
    );
    assert_eq!(main_body.matches("start_saved_data").count(), 1);
}

// The page's whole core-command surface is the window bar's: start_dragging from the header's drag region on
// every platform, and on Linux and Windows the three buttons, the maximise button's state read and its
// tauri://resize listener, and the drag region's double-click toggle (src/script/25-init.js, Tauri's drag.js).
// This runs Tauri's real permission check over the capability files, so an extra grant, such as core:default,
// turns a refused command into an allowed one.
#[test]
fn the_page_reaches_its_core_commands_and_no_others() {
    let app = tauri::test::mock_builder()
        .build(tauri::generate_context!(test = true))
        .expect("the test app builds from the real tauri.conf.json and capabilities");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("the main window builds");
    let url = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let call = |cmd: &str, body: serde_json::Value| {
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    };
    let is_refused = |cmd: &str, body: serde_json::Value| {
        call(cmd, body).is_err_and(|error| error.to_string().contains("not allowed"))
    };
    let listen =
        serde_json::json!({ "event": "tauri://resize", "target": { "kind": "Any" }, "handler": 1 });

    let mut refused = vec![
        ("plugin:app|version", serde_json::json!({})),
        (
            "plugin:event|emit",
            serde_json::json!({ "event": "page-event" }),
        ),
        (
            "plugin:window|set_title",
            serde_json::json!({ "value": "renamed" }),
        ),
    ];
    let mut allowed = vec![("plugin:window|start_dragging", serde_json::json!({}))];
    let window_bar = [
        ("plugin:window|is_maximized", serde_json::json!({})),
        (
            "plugin:window|internal_toggle_maximize",
            serde_json::json!({}),
        ),
        ("plugin:window|minimize", serde_json::json!({})),
        ("plugin:window|toggle_maximize", serde_json::json!({})),
        ("plugin:event|listen", listen),
        ("plugin:window|close", serde_json::json!({})),
    ];
    if cfg!(target_os = "macos") {
        refused.extend(window_bar);
    } else {
        allowed.extend(window_bar);
    }

    for (cmd, body) in refused {
        assert!(is_refused(cmd, body), "{cmd} must be refused");
    }
    for (cmd, body) in allowed {
        assert!(
            !is_refused(cmd, body),
            "{cmd} must pass the permission check"
        );
    }
}
