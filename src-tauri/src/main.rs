// Flowgauge desktop shell. The live-connect commands live in jira/ (read-only Jira
// pull). The Basic token enters page JavaScript only in the connect form and is passed
// once to Rust; retained credentials never enter app state, localStorage, or logs.
// A Jira sign-in may be remembered in the native OS store: a manual credential or an OAuth
// refresh token.
// See jira.rs, docs/desktop-shell.md, tests/live-connect.spec.ts, and
// tests/live-connect-oauth.spec.ts. The shell's opt-in smoke beacon (smoke.rs) is the real-webview
// acceptance check.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(test)]
#[path = "../desktop_csp.rs"]
mod desktop_csp;

#[cfg(test)]
#[path = "../jira_build_config.rs"]
mod jira_build_config;

mod ai;
mod auth_epoch;
mod desktop_instance;
mod diagnostics;
mod github;
mod http;
mod jira;
mod jira_credentials;
mod json_lines;
mod notices;
#[cfg(any(target_os = "linux", test))]
mod omarchy_theme;
mod smoke;
mod sync;
mod telemetry;
#[cfg(test)]
mod test_support;
mod time;
mod usage;
mod window;

#[cfg(target_os = "windows")]
use tauri::PhysicalSize;
use window::window_bar_kind;
#[cfg(target_os = "windows")]
use window::{startup_inner_size, startup_outer_position};

fn main() {
    let builder = tauri::Builder::default().manage(desktop_instance::PendingActivation::default());
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        desktop_instance::request_activation(app);
    }));
    builder
        // Desktop diagnostic log: a rotating local file recording what the live connector did
        // (operation/outcome/counts/timings/error-kind, never the token or payload) for voluntary
        // tester hand-off via jira_diagnostics. Zero telemetry — nothing is uploaded (diagnostics.rs).
        .plugin(diagnostics::log_plugin())
        .plugin(tauri_plugin_opener::init())
        // the usage exports' save dialog, opened from Rust; no capability grants the webview its
        // commands. Registering it still injects a script that replaces the webview's
        // window.alert and window.confirm with calls to those denied commands, so alert() becomes
        // an unhandled rejection and confirm() returns a Promise, which is always truthy.
        .plugin(tauri_plugin_dialog::init())
        .manage(jira::JiraSession::default())
        .manage(ai::AiSession::default())
        .manage(github::GithubSession::default())
        .manage(usage::UsageState::default())
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            window::title_bar_double_click,
            jira::session::jira_connect,
            jira::pull::jira_fetch,
            jira::pull::jira_cancel,
            jira::discovery::jira_boards,
            jira::discovery::jira_projects,
            jira::discovery::jira_board_config,
            jira::discovery::jira_fields,
            jira::session::jira_session_status,
            jira::session::jira_session_retry,
            jira::session::jira_disconnect,
            diagnostics::jira_diagnostics,
            jira::oauth::jira_oauth_begin,
            jira::oauth::jira_oauth_cancel,
            jira::oauth::jira_oauth_select_site,
            ai::ai_connect,
            ai::ai_local_models,
            ai::ai_complete,
            ai::ai_cancel,
            ai::ai_session_status,
            ai::ai_disconnect,
            github::github_device_begin,
            github::github_device_wait,
            github::github_cancel,
            github::github_session_status,
            github::github_session_retry,
            github::github_check,
            github::github_disconnect,
            github::github_repositories,
            github::github_repository_fetch,
            github::github_repositories_fetch,
            github::github_repository_estimate,
            github::github_engineering_flow_fetch,
            github::github_usage_pull_requests,
            github::github_usage_saved_pull_requests,
            github::github_project_fetch,
            github::github_project_merged_fetch,
            github::github_project_engineering_fetch,
            github::github_project_ci_fetch,
            github::github_project_cancel,
            github::github_ci_retry,
            github::github_repository_merged_fetch,
            github::github_repository_ci_fetch,
            github::github_load_report,
            usage::usage_regenerate,
            usage::usage_export,
            usage::usage_export_turns,
            usage::usage_extent,
            usage::usage_summary,
            usage::usage_page,
            usage::usage_open_report,
            usage::usage_telemetry_status,
            usage::usage_recording,
            usage::usage_set_recording,
            usage::usage_delete,
            #[cfg(target_os = "linux")]
            omarchy_theme::omarchy_theme_read,
            notices::open_third_party_notices
        ])
        .setup(|app| {
            use tauri::Manager;
            use tauri_plugin_dialog::DialogExt;
            // A malformed live target ends the run before any window or restore exists.
            #[cfg(debug_assertions)]
            let live_run = if std::env::var("FLOWGAUGE_SMOKE").as_deref() == Ok("1") {
                smoke::live_run(std::env::var_os("FLOWGAUGE_SMOKE_LIVE")).unwrap_or_else(|reason| {
                    println!("{}", smoke::live_line(&Err(reason)));
                    std::process::exit(1)
                })
            } else {
                None
            };
            let started = desktop_instance::with_owned_session(
                desktop_instance::production_paths(app.handle()),
                |owner, block_path, github_block_path| -> Result<(), Box<dyn std::error::Error>> {
                    github::start_saved_data(app.handle());
                    usage::launch_telemetry(app.handle());
                    app.state::<jira::JiraSession>()
                        .configure_persistence(owner.clone(), block_path);
                    app.state::<github::GithubSession>()
                        .configure_persistence(owner, github_block_path);
                    let config = app
                        .config()
                        .app
                        .windows
                        .iter()
                        .find(|window| window.label == "main")
                        .ok_or("main window configuration is missing")?;
                    let bar = window_bar_kind(
                        std::env::consts::OS,
                        std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some(),
                    );
                    #[cfg(debug_assertions)]
                    let builder = tauri::WebviewWindowBuilder::from_config(
                        app,
                        &smoke::live_window_config(config, live_run.as_ref()),
                    )?;
                    #[cfg(not(debug_assertions))]
                    let builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
                    let builder = builder
                        .decorations(bar == "traffic-lights")
                        .initialization_script(format!(
                            "window.__FLOWGAUGE_WINDOW_BAR__ = \"{bar}\"; window.__FLOWGAUGE_OS__ = \"{}\";",
                            std::env::consts::OS
                        ));
                    #[cfg(target_os = "linux")]
                    let builder = match app
                        .path()
                        .home_dir()
                        .ok()
                        .and_then(|home| omarchy_theme::init_script(&home))
                    {
                        Some(script) => builder.initialization_script(script),
                        None => builder,
                    };
                    #[cfg(target_os = "windows")]
                    let builder = builder.visible(false);
                    let window = builder.build()?;
                    #[cfg(target_os = "windows")]
                    {
                        let monitor = window
                            .primary_monitor()
                            .map_err(|error| format!("could not read startup primary monitor: {error}"))?
                            .ok_or("startup primary monitor is missing")?;
                        let work = monitor.work_area();
                        let scale = monitor.scale_factor();
                        let inner = window
                            .inner_size()
                            .map_err(|error| format!("could not read startup client size: {error}"))?;
                        let outer = window
                            .outer_size()
                            .map_err(|error| format!("could not read startup frame size: {error}"))?;
                        let frame = PhysicalSize::new(
                            outer.width.checked_sub(inner.width)
                                .ok_or("startup outer width is smaller than client width")?,
                            outer.height.checked_sub(inner.height)
                                .ok_or("startup outer height is smaller than client height")?,
                        );
                        let default = tauri::LogicalSize::new(config.width, config.height)
                            .to_physical::<u32>(scale);
                        let minimum = tauri::LogicalSize::new(
                            config.min_width.unwrap_or(0.0),
                            config.min_height.unwrap_or(0.0),
                        )
                        .to_physical::<u32>(scale);
                        let target = startup_inner_size(default, minimum, work.size, frame);
                        if inner != target {
                            window.set_size(target)
                                .map_err(|error| format!("could not set startup client size: {error}"))?;
                        }
                        let inner = window.inner_size()
                            .map_err(|error| format!("could not verify startup client size: {error}"))?;
                        let outer = window.outer_size()
                            .map_err(|error| format!("could not verify startup frame size: {error}"))?;
                        if inner != target
                            || outer.width.checked_sub(inner.width) != Some(frame.width)
                            || outer.height.checked_sub(inner.height) != Some(frame.height)
                        {
                            return Err("startup window did not retain the requested client size and measured frame".into());
                        }
                        let position = startup_outer_position(work.position, work.size, outer);
                        window.set_position(position)
                            .map_err(|error| format!("could not set startup frame position: {error}"))?;
                        let actual_position = window.outer_position()
                            .map_err(|error| format!("could not verify startup frame position: {error}"))?;
                        let actual_outer = window.outer_size()
                            .map_err(|error| format!("could not verify positioned startup frame size: {error}"))?;
                        if actual_position != position || actual_outer != outer {
                            return Err("startup window did not retain the requested frame position and size".into());
                        }
                        window.show()
                            .map_err(|error| format!("could not show startup window: {error}"))?;
                    }
                    #[cfg(not(target_os = "windows"))]
                    let _ = window;
                    desktop_instance::activate_existing_main(app.handle());
                    #[cfg(debug_assertions)]
                    smoke::install_smoke_beacon(app, live_run);
                    Ok(())
                },
            );
            match started {
                Ok(result) => result,
                Err(issue) => {
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(issue.message())
                        .show(move |_| handle.exit(1));
                    Ok(())
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Flowgauge")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                desktop_instance::request_activation(app);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests;

// Cargo passes tauri-build's static-runtime link flags to this test binary too, and a DLL the
// binary imports is loaded before any test runs.
#[cfg(all(test, windows))]
mod vc_runtime_tests;
