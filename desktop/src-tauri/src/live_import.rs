use crate::config::STORE_FILENAME;
use eyre::{Context, Result};
use serde_json::{Map, Value};
use std::{fs, path::Path};
use tauri::{App, Manager};

/// The released vibe's identifier. The live build (tauri.live.conf.json) installs beside it
/// under its own, so the released updater can never replace it.
pub const RELEASED_IDENTIFIER: &str = "github.com.thewh1teagle.vibe";

/// On the live build's first start, take over the released app's settings and keep using its
/// models folder, so switching does not mean setting up and downloading everything again.
/// Runs before the store is loaded, and before logging, so it reports whether it imported.
pub fn import_released_settings(app: &App) -> Result<bool> {
    if app.config().identifier == RELEASED_IDENTIFIER {
        return Ok(false);
    }
    let config_dir = app.path().app_config_dir()?;
    let store_path = config_dir.join(STORE_FILENAME);
    if store_path.exists() {
        return Ok(false);
    }
    let Some(released_store) = sibling(&config_dir).map(|dir| dir.join(STORE_FILENAME)) else {
        return Ok(false);
    };
    if !released_store.exists() {
        return Ok(false);
    }

    let text = fs::read_to_string(&released_store).with_context(|| format!("failed to read {}", released_store.display()))?;
    let mut settings: Map<String, Value> = serde_json::from_str(&text)?;
    if let Some(released_models) = sibling(&app.path().app_local_data_dir()?).filter(|dir| dir.exists()) {
        settings
            .entry("models_folder")
            .or_insert_with(|| Value::String(released_models.to_string_lossy().into_owned()));
    }

    // Paired phones know the desktop by this key. Copied before the settings, whose file marks
    // the import done: a failure here leaves the whole import to retry on the next start.
    if let Some(released_key) = sibling(&app.path().app_data_dir()?).map(|dir| dir.join("handoff").join("endpoint.key")) {
        if released_key.exists() {
            let handoff_dir = app.path().app_data_dir()?.join("handoff");
            fs::create_dir_all(&handoff_dir)?;
            fs::copy(&released_key, handoff_dir.join("endpoint.key"))?;
        }
    }
    // Renamed into place, so a half-written file never counts as done.
    let partial = store_path.with_extension("json.import");
    fs::write(&partial, serde_json::to_string_pretty(&settings)?)?;
    fs::rename(&partial, &store_path)?;
    Ok(true)
}

/// The released app's folder next to one of ours.
fn sibling(dir: &Path) -> Option<std::path::PathBuf> {
    dir.parent().map(|parent| parent.join(RELEASED_IDENTIFIER))
}
