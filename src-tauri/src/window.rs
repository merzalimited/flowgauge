#[cfg(any(target_os = "macos", test))]
use serde::Serialize;
#[cfg(any(target_os = "windows", test))]
use tauri::{PhysicalPosition, PhysicalSize};

// Names the window bar the page draws, a closed set handed to it as window.__FLOWGAUGE_WINDOW_BAR__.
// macOS keeps the system traffic lights over the header; elsewhere the system title bar is off and the
// page draws the buttons. Hyprland has no minimise and tiles instead of maximising, so it gets close only.
pub(super) fn window_bar_kind(os: &str, hyprland: bool) -> &'static str {
    match (os, hyprland) {
        ("macos", _) => "traffic-lights",
        ("linux", true) => "close-only",
        _ => "controls",
    }
}

// What a double-click on the macOS title bar does. Tauri's drag script maximises whatever the Mac setting says,
// so the page calls `title_bar_double_click` instead and the stored "Double-click a window's title bar to" choice
// decides. Full screen has no title bar to act on; an unset or unknown value keeps the maximise Tauri did before.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
enum TitleBarDoubleClick {
    Nothing,
    Minimise,
    ToggleMaximise,
}

#[cfg(any(target_os = "macos", test))]
fn title_bar_double_click_action(setting: Option<&str>, full_screen: bool) -> TitleBarDoubleClick {
    if full_screen {
        return TitleBarDoubleClick::Nothing;
    }
    match setting {
        Some("Minimize") => TitleBarDoubleClick::Minimise,
        Some("None") => TitleBarDoubleClick::Nothing,
        _ => TitleBarDoubleClick::ToggleMaximise,
    }
}

// Why the title bar double-click failed, as the page receives it: `{kind}`. The page fires the call
// and ignores the result.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum WindowFailure {
    WindowCallFailed,
}

// Carries out the chosen action on the window. Also compiled in test builds on Linux and Windows, where
// nothing calls it, so a type error in it shows on every machine, not only on a Mac.
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn apply_title_bar_double_click<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    setting: Option<&str>,
) -> Result<(), WindowFailure> {
    fn window_call<T>(result: tauri::Result<T>) -> Result<T, WindowFailure> {
        result.map_err(|_| WindowFailure::WindowCallFailed)
    }
    match title_bar_double_click_action(setting, window_call(window.is_fullscreen())?) {
        TitleBarDoubleClick::Nothing => Ok(()),
        TitleBarDoubleClick::Minimise => window_call(window.minimize()),
        TitleBarDoubleClick::ToggleMaximise if window_call(window.is_maximized())? => {
            window_call(window.unmaximize())
        }
        TitleBarDoubleClick::ToggleMaximise => window_call(window.maximize()),
    }
}

// Read on every click, so a change in System Settings applies at once. The older
// AppleMiniaturizeOnDoubleClick key is deliberately ignored.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn title_bar_double_click(window: tauri::WebviewWindow) -> Result<(), WindowFailure> {
    use objc2_foundation::{NSString, NSUserDefaults};

    let setting = NSUserDefaults::standardUserDefaults()
        .stringForKey(&NSString::from_str("AppleActionOnDoubleClick"))
        .map(|value| value.to_string());
    apply_title_bar_double_click(&window, setting.as_deref())
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn startup_inner_size(
    default: PhysicalSize<u32>,
    minimum: PhysicalSize<u32>,
    work: PhysicalSize<u32>,
    frame: PhysicalSize<u32>,
) -> PhysicalSize<u32> {
    PhysicalSize::new(
        minimum
            .width
            .max(default.width.min(work.width.saturating_sub(frame.width))),
        minimum
            .height
            .max(default.height.min(work.height.saturating_sub(frame.height))),
    )
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn startup_outer_position(
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        origin.x + (work.width.saturating_sub(outer.width) / 2) as i32,
        origin.y + (work.height.saturating_sub(outer.height) / 2) as i32,
    )
}

#[cfg(test)]
mod tests;
