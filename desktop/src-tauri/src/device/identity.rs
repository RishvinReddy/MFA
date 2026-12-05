use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::storage::dpapi;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentity {
    pub device_id: String,
    pub device_name: String,
    pub client_type: String,
    pub persisted_dpapi: bool,
}

fn default_device_store_path() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("BioShieldDesktop");
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to prepare device state dir: {e}"))?;
    Ok(dir.join("device_identity.dpapi"))
}

pub fn resolve_windows_device_name() -> String {
    let host = std::env::var("COMPUTERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Windows-Workstation".to_string());
    format!("BioShield Desktop ({host})")
        .chars()
        .take(128)
        .collect()
}

pub fn load_or_create_device_identity_at(path: &Path) -> Result<DeviceIdentity, String> {
    if path.exists() {
        let encrypted =
            fs::read(path).map_err(|e| format!("Failed reading device identity file: {e}"))?;
        if let Ok(raw) = dpapi::unprotect(&encrypted) {
            if let Ok(id_str) = String::from_utf8(raw) {
                let trimmed = id_str.trim();
                if Uuid::parse_str(trimmed).is_ok() {
                    return Ok(DeviceIdentity {
                        device_id: trimmed.to_string(),
                        device_name: resolve_windows_device_name(),
                        client_type: "DESKTOP".to_string(),
                        persisted_dpapi: true,
                    });
                }
            }
        }
        // If corrupted or unreadable under current Windows user, rotate cleanly to a fresh CSPRNG UUID
    }

    let generated = Uuid::new_v4().to_string();
    let sealed = dpapi::protect(generated.as_bytes()).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create parent dir: {e}"))?;
    }
    fs::write(path, sealed).map_err(|e| format!("Failed writing DPAPI device identity: {e}"))?;

    Ok(DeviceIdentity {
        device_id: generated,
        device_name: resolve_windows_device_name(),
        client_type: "DESKTOP".to_string(),
        persisted_dpapi: true,
    })
}

pub fn get_or_create_device_identity() -> Result<DeviceIdentity, String> {
    let path = default_device_store_path()?;
    load_or_create_device_identity_at(&path)
}

#[tauri::command]
pub fn get_device_identity() -> Result<DeviceIdentity, String> {
    get_or_create_device_identity()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_and_persists_dpapi_protected_device_id_across_restarts() {
        let tmp_dir = std::env::temp_dir().join(format!("bs_dev_test_{}", Uuid::new_v4()));
        let file = tmp_dir.join("device_identity.dpapi");

        let first = load_or_create_device_identity_at(&file).expect("create device identity");
        assert!(Uuid::parse_str(&first.device_id).is_ok());
        assert_eq!(first.client_type, "DESKTOP");
        assert!(first.persisted_dpapi);

        let raw_bytes = fs::read(&file).unwrap();
        let as_lossy = String::from_utf8_lossy(&raw_bytes);
        assert!(
            !as_lossy.contains(&first.device_id),
            "device_id file must be DPAPI-protected, not plaintext"
        );

        let second = load_or_create_device_identity_at(&file).expect("reload device identity");
        assert_eq!(first.device_id, second.device_id);

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn rotates_device_id_safely_when_file_is_corrupted() {
        let tmp_dir = std::env::temp_dir().join(format!("bs_dev_corrupt_{}", Uuid::new_v4()));
        let file = tmp_dir.join("device_identity.dpapi");
        fs::create_dir_all(&tmp_dir).unwrap();
        fs::write(&file, b"not_valid_dpapi_data").unwrap();

        let recovered = load_or_create_device_identity_at(&file).expect("recover via rotation");
        assert!(Uuid::parse_str(&recovered.device_id).is_ok());
        assert!(recovered.persisted_dpapi);

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
