use super::{init_script, read_theme, OmarchyThemeAnswer, ThemeMode, MAX_FILE_BYTES};
use crate::test_support::TempDir;
use std::path::PathBuf;

// Verbatim from Omarchy's built-in themes.
const MATTE_BLACK: &str = r##"mode = "dark"

accent = "#e68e0d"
selection = "#2a2a2a"
muted = "#333333"

background = "#121212"
dark_background = "#0d0d0d"
darker_background = "#090909"
lighter_background = "#1e1e1e"

foreground = "#bebebe"
dark_foreground = "#555555"
light_foreground = "#8a8a8d"
bright_foreground = "#bebebe"

red = "#D35F5F"
yellow = "#b91c1c"
orange = "#c63d3d"
green = "#FFC107"
cyan = "#bebebe"
blue = "#e68e0d"
magenta = "#D35F5F"
brown = "#631e1e"

bright_red = "#B91C1C"
bright_yellow = "#b90a0a"
bright_green = "#FFC107"
bright_cyan = "#eaeaea"
bright_blue = "#f59e0b"
bright_magenta = "#B91C1C"
"##;

const WHITE: &str = r##"mode = "light"

accent = "#6e6e6e"
selection = "#c0c0c0"
muted = "#808080"

background = "#ffffff"
dark_background = "#f5f5f5"
darker_background = "#e8e8e8"
lighter_background = "#c0c0c0"

foreground = "#000000"
dark_foreground = "#c0c0c0"
light_foreground = "#000000"
bright_foreground = "#000000"

red = "#2a2a2a"
yellow = "#4a4a4a"
green = "#3a3a3a"
cyan = "#3e3e3e"
blue = "#1a1a1a"
magenta = "#2e2e2e"

bright_red = "#2a2a2a"
bright_yellow = "#4a4a4a"
bright_green = "#3a3a3a"
bright_cyan = "#3e3e3e"
bright_blue = "#1a1a1a"
bright_magenta = "#2e2e2e"
"##;

const COLOURS: &str = "background = \"#101010\"\nforeground = \"#e0e0e0\"\naccent = \"#3366cc\"\n";

fn theme_dir(home: &TempDir) -> PathBuf {
    let dir = home.0.join(".local/state/omarchy/current/theme");
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn home_with_colors(bytes: impl AsRef<[u8]>) -> TempDir {
    let home = TempDir::new("omarchy");
    std::fs::write(theme_dir(&home).join("colors.toml"), bytes).unwrap();
    home
}

fn answer_for(bytes: impl AsRef<[u8]>) -> OmarchyThemeAnswer {
    read_theme(&home_with_colors(bytes).0)
}

fn mode_of(answer: OmarchyThemeAnswer) -> ThemeMode {
    match answer {
        OmarchyThemeAnswer::Theme { mode, .. } => mode,
        OmarchyThemeAnswer::Unavailable => panic!("expected a theme"),
    }
}

fn with_key_removed(sample: &str, key: &str) -> String {
    let removed: Vec<&str> = sample
        .lines()
        .filter(|line| !line.starts_with(&format!("{key} =")))
        .collect();
    assert_ne!(
        removed.len(),
        sample.lines().count(),
        "{key} was in the sample"
    );
    removed.join("\n")
}

#[test]
fn omarchy_theme_refuses_every_value_that_is_not_a_colour() {
    let hostile = [
        "url(https://example.invalid/x)",
        "red",
        "#fff",
        "#12345g",
        "#1234567",
        "#12345678",
        "#123456 url(https://example.invalid/x)",
        "#123456;x",
        "#123456\n",
        "var(--x)",
        "",
    ];
    for key in ["background", "foreground", "accent"] {
        let others = with_key_removed(COLOURS, key);
        assert!(
            matches!(
                answer_for(format!("{key} = \"#123456\"\n{others}\n")),
                OmarchyThemeAnswer::Theme { .. }
            ),
            "the file is otherwise good when {key} is a colour"
        );
        for value in hostile {
            let answer = answer_for(format!("{key} = {value:?}\n{others}\n"));
            assert_eq!(answer, OmarchyThemeAnswer::Unavailable, "{key} = {value:?}");
            assert_eq!(
                serde_json::to_string(&answer).unwrap(),
                r#"{"status":"unavailable"}"#,
                "{key} = {value:?}"
            );
        }
    }
}

#[test]
fn omarchy_theme_is_unavailable_when_the_file_is_missing() {
    let home = TempDir::new("omarchy");
    theme_dir(&home);
    assert_eq!(read_theme(&home.0), OmarchyThemeAnswer::Unavailable);
}

#[test]
fn omarchy_theme_is_unavailable_when_a_directory_is_at_the_path() {
    let home = TempDir::new("omarchy");
    std::fs::create_dir(theme_dir(&home).join("colors.toml")).unwrap();
    assert_eq!(read_theme(&home.0), OmarchyThemeAnswer::Unavailable);
}

#[cfg(unix)]
#[test]
fn omarchy_theme_does_not_block_on_a_named_pipe() {
    let home = TempDir::new("omarchy");
    let pipe = theme_dir(&home).join("colors.toml");
    let c_path = std::ffi::CString::new(pipe.to_str().unwrap()).unwrap();
    // SAFETY: c_path is a valid NUL-terminated path that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
    let root = home.0.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || sender.send(read_theme(&root)));
    // Opening a pipe with no writer never returns, so a read that reaches it fails here instead of hanging.
    assert_eq!(
        receiver
            .recv_timeout(std::time::Duration::from_secs(30))
            .unwrap(),
        OmarchyThemeAnswer::Unavailable
    );
}

#[test]
fn omarchy_theme_is_unavailable_above_the_size_cap() {
    let cap = MAX_FILE_BYTES as usize;
    let padded = |total: usize| {
        let mut text = format!("{COLOURS}# ");
        text.push_str(&"x".repeat(total - text.len()));
        text
    };
    assert!(matches!(
        answer_for(padded(cap)),
        OmarchyThemeAnswer::Theme { .. }
    ));
    assert_eq!(answer_for(padded(cap + 1)), OmarchyThemeAnswer::Unavailable);
}

#[test]
fn omarchy_theme_is_unavailable_when_the_file_is_not_utf8() {
    let mut bytes = format!("{COLOURS}# ").into_bytes();
    bytes.push(0xff);
    assert_eq!(answer_for(bytes), OmarchyThemeAnswer::Unavailable);
}

#[test]
fn omarchy_theme_is_unavailable_when_the_toml_is_truncated() {
    assert_eq!(
        answer_for(format!("{COLOURS}mode = \"da")),
        OmarchyThemeAnswer::Unavailable
    );
}

#[test]
fn omarchy_theme_is_unavailable_when_a_value_is_not_a_string() {
    for line in ["mode = 3", "theme_type = true"] {
        assert_eq!(
            answer_for(format!("{COLOURS}{line}\n")),
            OmarchyThemeAnswer::Unavailable,
            "{line}"
        );
    }
    for key in ["background", "foreground", "accent"] {
        let others = with_key_removed(COLOURS, key);
        assert_eq!(
            answer_for(format!("{key} = 1212\n{others}\n")),
            OmarchyThemeAnswer::Unavailable,
            "{key}"
        );
    }
}

#[test]
fn omarchy_theme_is_unavailable_when_a_required_key_is_missing() {
    for key in ["background", "foreground", "accent"] {
        assert_eq!(
            answer_for(with_key_removed(MATTE_BLACK, key)),
            OmarchyThemeAnswer::Unavailable,
            "{key}"
        );
    }
}

#[test]
fn omarchy_theme_reads_the_built_in_samples() {
    assert_eq!(
        answer_for(MATTE_BLACK),
        OmarchyThemeAnswer::Theme {
            mode: ThemeMode::Dark,
            background: "#121212".to_string(),
            foreground: "#bebebe".to_string(),
            accent: "#e68e0d".to_string(),
        }
    );
    assert_eq!(
        answer_for(WHITE),
        OmarchyThemeAnswer::Theme {
            mode: ThemeMode::Light,
            background: "#ffffff".to_string(),
            foreground: "#000000".to_string(),
            accent: "#6e6e6e".to_string(),
        }
    );
}

#[test]
fn omarchy_theme_answer_has_exactly_the_closed_shape() {
    assert_eq!(
        serde_json::to_value(answer_for(MATTE_BLACK)).unwrap(),
        serde_json::json!({
            "status": "theme",
            "mode": "dark",
            "background": "#121212",
            "foreground": "#bebebe",
            "accent": "#e68e0d",
        })
    );
}

#[test]
fn omarchy_theme_normalises_a_colour_to_lowercase() {
    assert_eq!(
        answer_for("background = \"#ABCDEF\"\nforeground = \"#0A0B0C\"\naccent = \"#FfEeDd\"\n"),
        OmarchyThemeAnswer::Theme {
            mode: ThemeMode::Light,
            background: "#abcdef".to_string(),
            foreground: "#0a0b0c".to_string(),
            accent: "#ffeedd".to_string(),
        }
    );
}

#[test]
fn omarchy_theme_mode_key_wins_over_every_other_signal() {
    let home = home_with_colors(
        "mode = \"dark\"\ntheme_type = \"light\"\nbackground = \"#ffffff\"\nforeground = \"#000000\"\naccent = \"#3366cc\"\n",
    );
    std::fs::write(theme_dir(&home).join("light.mode"), "").unwrap();
    assert_eq!(mode_of(read_theme(&home.0)), ThemeMode::Dark);
}

#[test]
fn omarchy_theme_type_key_wins_over_the_light_mode_file_and_the_background() {
    let home = home_with_colors(format!("theme_type = \"dark\"\n{COLOURS}"));
    std::fs::write(theme_dir(&home).join("light.mode"), "").unwrap();
    assert_eq!(mode_of(read_theme(&home.0)), ThemeMode::Dark);
    assert_eq!(
        mode_of(answer_for(format!("theme_type = \"light\"\n{COLOURS}"))),
        ThemeMode::Light
    );
}

#[test]
fn omarchy_theme_light_mode_file_wins_over_a_dark_background() {
    let home = home_with_colors(COLOURS);
    assert_eq!(mode_of(read_theme(&home.0)), ThemeMode::Dark);
    std::fs::write(theme_dir(&home).join("light.mode"), "").unwrap();
    assert_eq!(mode_of(read_theme(&home.0)), ThemeMode::Light);
}

#[test]
fn omarchy_theme_background_decides_above_a_channel_sum_of_382() {
    let with_background = |background: &str| {
        answer_for(format!(
            "background = \"{background}\"\nforeground = \"#000000\"\naccent = \"#3366cc\"\n"
        ))
    };
    assert_eq!(mode_of(with_background("#7f7f80")), ThemeMode::Dark);
    assert_eq!(mode_of(with_background("#7f8080")), ThemeMode::Light);
}

#[test]
fn omarchy_theme_bad_mode_gives_unavailable() {
    for line in [
        "mode = \"solar\"",
        "mode = \"Dark\"",
        "mode = \"\"",
        "mode = \"solar\"\ntheme_type = \"dark\"",
        "theme_type = \"solar\"",
    ] {
        assert_eq!(
            answer_for(format!("{line}\n{COLOURS}")),
            OmarchyThemeAnswer::Unavailable,
            "{line}"
        );
    }
}

#[test]
fn omarchy_theme_no_init_script_when_the_current_directory_is_absent() {
    let home = TempDir::new("omarchy");
    assert_eq!(init_script(&home.0), None);
    std::fs::create_dir_all(home.0.join(".local/state/omarchy")).unwrap();
    std::fs::write(home.0.join(".local/state/omarchy/current"), "").unwrap();
    assert_eq!(init_script(&home.0), None);
}

#[test]
fn omarchy_theme_init_script_carries_the_closed_answer() {
    let home = TempDir::new("omarchy");
    std::fs::create_dir_all(home.0.join(".local/state/omarchy/current")).unwrap();
    assert_eq!(
        init_script(&home.0).unwrap(),
        r#"window.__FLOWGAUGE_OMARCHY__ = {"status":"unavailable"};"#
    );
    std::fs::write(theme_dir(&home).join("colors.toml"), MATTE_BLACK).unwrap();
    assert_eq!(
        init_script(&home.0).unwrap(),
        r##"window.__FLOWGAUGE_OMARCHY__ = {"status":"theme","mode":"dark","background":"#121212","foreground":"#bebebe","accent":"#e68e0d"};"##
    );
}
