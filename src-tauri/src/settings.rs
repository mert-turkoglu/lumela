//! App-level settings the Rust side needs (the editor's own preferences live in the UI).

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    /// Start in the tray without showing the editor.
    pub hide_at_launch: bool,
    /// Hide the editor window before capturing so it is not in the screenshot.
    pub hide_editor_while_capturing: bool,
    /// Keep every capture in the history.
    pub keep_history: bool,
    /// How many screenshots the history keeps; older ones are removed.
    pub history_limit: usize,
}

/// History size used when none is saved (and the value settings saved before it existed get).
pub const DEFAULT_HISTORY_LIMIT: usize = 200;
/// Bounds for `history_limit`, so a hand-edited settings file cannot empty or flood the history.
pub const MIN_HISTORY_LIMIT: usize = 1;
pub const MAX_HISTORY_LIMIT: usize = 10_000;

impl AppSettings {
    /// `history_limit` within its bounds.
    pub fn history_limit(&self) -> usize {
        self.history_limit.clamp(MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT)
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            hide_at_launch: false,
            hide_editor_while_capturing: true,
            keep_history: true,
            history_limit: DEFAULT_HISTORY_LIMIT,
        }
    }
}

fn file<R: Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

pub fn load<R: Runtime>(app: &AppHandle<R>) -> AppSettings {
    file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save<R: Runtime>(app: &AppHandle<R>, s: &AppSettings) -> Result<(), String> {
    let p = file(app).ok_or("config dir unavailable")?;
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    std::fs::write(p, serde_json::to_string_pretty(s).unwrap()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let s: AppSettings = serde_json::from_str(r#"{"hideAtLaunch":true}"#).unwrap();
        assert!(s.hide_at_launch);
        assert!(s.hide_editor_while_capturing);
        assert!(s.keep_history);
        assert_eq!(s.history_limit, DEFAULT_HISTORY_LIMIT);
    }

    #[test]
    fn settings_saved_before_history_limit_still_load() {
        // The exact file written by versions without the field.
        let old = r#"{
  "hideAtLaunch": false,
  "hideEditorWhileCapturing": false,
  "keepHistory": true
}"#;
        let s: AppSettings = serde_json::from_str(old).unwrap();
        assert!(!s.hide_editor_while_capturing);
        assert_eq!(s.history_limit(), 200);
    }

    #[test]
    fn history_limit_round_trips_in_camel_case() {
        let s = AppSettings { history_limit: 50, ..AppSettings::default() };
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"historyLimit\":50"), "{json}");
        assert_eq!(serde_json::from_str::<AppSettings>(&json).unwrap(), s);
    }

    #[test]
    fn history_limit_is_kept_within_bounds() {
        let at = |n| AppSettings { history_limit: n, ..AppSettings::default() }.history_limit();
        assert_eq!(at(0), MIN_HISTORY_LIMIT);
        assert_eq!(at(20), 20);
        assert_eq!(at(500), 500);
        assert_eq!(at(usize::MAX), MAX_HISTORY_LIMIT);
    }

    #[test]
    fn a_zero_history_limit_keeps_the_other_settings() {
        let s: AppSettings = serde_json::from_str(r#"{"hideAtLaunch":true,"historyLimit":0}"#).unwrap();
        assert!(s.hide_at_launch);
        assert_eq!(s.history_limit(), MIN_HISTORY_LIMIT);
    }
}
