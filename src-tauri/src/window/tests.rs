use super::{
    startup_inner_size, startup_outer_position, title_bar_double_click_action, window_bar_kind,
    TitleBarDoubleClick, WindowFailure,
};
use tauri::{PhysicalPosition, PhysicalSize};

#[test]
fn startup_inner_size_accounts_for_frame_without_lowering_minima() {
    let default = PhysicalSize::new(1440, 920);
    let minimum = PhysicalSize::new(900, 600);
    let frame = PhysicalSize::new(16, 9);
    for (work, expected) in [
        (PhysicalSize::new(1920, 1152), PhysicalSize::new(1440, 920)),
        (PhysicalSize::new(1280, 752), PhysicalSize::new(1264, 743)),
        (PhysicalSize::new(800, 550), PhysicalSize::new(900, 600)),
    ] {
        assert_eq!(startup_inner_size(default, minimum, work, frame), expected);
    }
}

#[test]
fn startup_outer_position_centers_actual_frame_and_anchors_oversized_axes() {
    for (origin, work, outer, expected) in [
        (
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1152),
            PhysicalSize::new(1456, 929),
            PhysicalPosition::new(232, 111),
        ),
        (
            PhysicalPosition::new(-1920, 40),
            PhysicalSize::new(1920, 1152),
            PhysicalSize::new(1456, 929),
            PhysicalPosition::new(-1688, 151),
        ),
        (
            PhysicalPosition::new(50, 60),
            PhysicalSize::new(800, 550),
            PhysicalSize::new(916, 609),
            PhysicalPosition::new(50, 60),
        ),
        (
            PhysicalPosition::new(50, 60),
            PhysicalSize::new(1000, 550),
            PhysicalSize::new(916, 609),
            PhysicalPosition::new(92, 60),
        ),
    ] {
        assert_eq!(startup_outer_position(origin, work, outer), expected);
    }
}

#[test]
fn window_bar_kind_names_the_bar_each_platform_draws() {
    assert_eq!(window_bar_kind("macos", false), "traffic-lights");
    assert_eq!(window_bar_kind("macos", true), "traffic-lights");
    assert_eq!(window_bar_kind("linux", true), "close-only");
    assert_eq!(window_bar_kind("linux", false), "controls");
    assert_eq!(window_bar_kind("windows", false), "controls");
}

#[test]
fn title_bar_double_click_action_follows_the_system_setting() {
    for (setting, expected) in [
        (Some("Minimize"), TitleBarDoubleClick::Minimise),
        (Some("None"), TitleBarDoubleClick::Nothing),
        (Some("Maximize"), TitleBarDoubleClick::ToggleMaximise),
        (Some("Fill"), TitleBarDoubleClick::ToggleMaximise),
        (None, TitleBarDoubleClick::ToggleMaximise),
        (Some(""), TitleBarDoubleClick::ToggleMaximise),
        (Some("1"), TitleBarDoubleClick::ToggleMaximise),
        (Some("minimize"), TitleBarDoubleClick::ToggleMaximise),
    ] {
        assert_eq!(title_bar_double_click_action(setting, false), expected);
    }
}

#[test]
fn title_bar_double_click_action_does_nothing_in_full_screen() {
    for setting in [Some("Minimize"), None] {
        assert_eq!(
            title_bar_double_click_action(setting, true),
            TitleBarDoubleClick::Nothing
        );
    }
}

// The wire object of each failure, as a literal. The match has no wildcard arm, so a new variant
// cannot compile until it has its row.
fn expected(failure: &WindowFailure) -> serde_json::Value {
    match failure {
        WindowFailure::WindowCallFailed => serde_json::json!({ "kind": "window-call-failed" }),
    }
}

// Every kind the page decodes is pinned: each failure is checked against its row.
#[test]
fn window_failure_kinds_serialise_as_named_kinds() {
    let failure = WindowFailure::WindowCallFailed;
    assert_eq!(
        serde_json::to_value(&failure).unwrap(),
        expected(&failure),
        "wire object of {failure:?}"
    );
}
