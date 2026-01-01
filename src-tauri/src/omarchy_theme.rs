// Reads the current Omarchy theme's colours for the page. The file is untrusted: it crosses into the
// app's styling, so the only thing that leaves here is a closed answer whose colours were rebuilt from
// parsed digits, with no reason or error text that could carry file contents. See docs/desktop-shell.md.
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::Read;
use std::path::Path;

// Omarchy hardcodes this path under the home directory; it does not follow XDG_STATE_HOME.
const CURRENT_DIR: &str = ".local/state/omarchy/current";
const THEME_DIR: &str = "theme";
const COLORS_FILE: &str = "colors.toml";
const LIGHT_MODE_FILE: &str = "light.mode";
const MAX_FILE_BYTES: u64 = 64 * 1024;
// Omarchy's own auto-detect: a background whose channels sum above this is light.
const LIGHT_CHANNEL_SUM: u32 = 382;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    Dark,
    Light,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum OmarchyThemeAnswer {
    Theme {
        mode: ThemeMode,
        background: String,
        foreground: String,
        accent: String,
    },
    Unavailable,
}

#[derive(Deserialize)]
struct ColorsFile {
    mode: Option<String>,
    theme_type: Option<String>,
    background: Option<String>,
    foreground: Option<String>,
    accent: Option<String>,
}

// `#` plus exactly six ASCII hex digits, as the number they spell.
fn parse_colour(value: &str) -> Option<u32> {
    let digits = value
        .strip_prefix('#')?
        .chars()
        .map(|digit| digit.to_digit(16))
        .collect::<Option<Vec<u32>>>()?;
    (digits.len() == 6).then(|| digits.iter().fold(0, |colour, digit| colour * 16 + digit))
}

fn colour_text(colour: u32) -> String {
    format!("#{colour:06x}")
}

// Omarchy's precedence: `mode`, then `theme_type`, then a light.mode file beside colors.toml, then the
// background's channel sum. A stated value that is neither word refuses the whole answer.
fn theme_mode(colors: &ColorsFile, theme_dir: &Path, background: u32) -> Option<ThemeMode> {
    match colors.mode.as_deref().or(colors.theme_type.as_deref()) {
        Some("dark") => Some(ThemeMode::Dark),
        Some("light") => Some(ThemeMode::Light),
        Some(_) => None,
        None => {
            let channel_sum = (background >> 16) + ((background >> 8) & 0xff) + (background & 0xff);
            if theme_dir.join(LIGHT_MODE_FILE).is_file() || channel_sum > LIGHT_CHANNEL_SUM {
                Some(ThemeMode::Light)
            } else {
                Some(ThemeMode::Dark)
            }
        }
    }
}

// The regular-file check comes first because opening a named pipe would block until a writer appears.
fn read_colors_text(path: &Path) -> Option<String> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn read_theme_dir(theme_dir: &Path) -> Option<OmarchyThemeAnswer> {
    let text = read_colors_text(&theme_dir.join(COLORS_FILE))?;
    let colors: ColorsFile = toml::from_str(&text).ok()?;
    let background = parse_colour(colors.background.as_deref()?)?;
    let foreground = parse_colour(colors.foreground.as_deref()?)?;
    let accent = parse_colour(colors.accent.as_deref()?)?;
    Some(OmarchyThemeAnswer::Theme {
        mode: theme_mode(&colors, theme_dir, background)?,
        background: colour_text(background),
        foreground: colour_text(foreground),
        accent: colour_text(accent),
    })
}

fn read_theme(home: &Path) -> OmarchyThemeAnswer {
    read_theme_dir(&home.join(CURRENT_DIR).join(THEME_DIR))
        .unwrap_or(OmarchyThemeAnswer::Unavailable)
}

// The startup script that gives the page its first paint without a flash, only where Omarchy is proven.
// Without it the page offers no Omarchy control and never polls.
pub fn init_script(home: &Path) -> Option<String> {
    if !home.join(CURRENT_DIR).is_dir() {
        return None;
    }
    let answer = serde_json::to_string(&read_theme(home)).ok()?;
    Some(format!("window.__FLOWGAUGE_OMARCHY__ = {answer};"))
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn omarchy_theme_read(app: tauri::AppHandle) -> OmarchyThemeAnswer {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || match app.path().home_dir() {
        Ok(home) => read_theme(&home),
        Err(_) => OmarchyThemeAnswer::Unavailable,
    })
    .await
    .unwrap_or(OmarchyThemeAnswer::Unavailable)
}

#[cfg(test)]
mod tests;
