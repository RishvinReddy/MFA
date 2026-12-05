use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use keyring::{Entry, Error as KeyringError};
use thiserror::Error;

use crate::storage::dpapi;

pub const CREDENTIAL_SERVICE: &str = "com.bioshield.desktop";
pub const CREDENTIAL_ACCOUNT: &str = "refresh_token";
const TOKEN_PREFIX: &str = "dpapi:v1:";

#[derive(Debug, Error)]
pub enum CredentialError {
    #[error("Refresh token cannot be empty")]
    EmptyToken,
    #[error("No saved desktop session found in Windows Credential Manager")]
    NotFound,
    #[error("Stored desktop credential is corrupted or cannot be decrypted")]
    Corrupted,
    #[error("Windows Credential Manager error: {0}")]
    BackendFailure(String),
}

pub trait SecretBackend {
    fn write_secret(&self, value: &str) -> Result<(), CredentialError>;
    fn read_secret(&self) -> Result<String, CredentialError>;
    fn delete_secret(&self) -> Result<(), CredentialError>;
}

pub struct WindowsCredentialManager {
    service: String,
    account: String,
}

impl Default for WindowsCredentialManager {
    fn default() -> Self {
        Self::new(CREDENTIAL_SERVICE, CREDENTIAL_ACCOUNT)
    }
}

impl WindowsCredentialManager {
    pub fn new(service: impl Into<String>, account: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
        }
    }

    fn entry(&self) -> Result<Entry, CredentialError> {
        Entry::new(&self.service, &self.account)
            .map_err(|e| CredentialError::BackendFailure(e.to_string()))
    }
}

impl SecretBackend for WindowsCredentialManager {
    fn write_secret(&self, value: &str) -> Result<(), CredentialError> {
        let entry = self.entry()?;
        entry
            .set_password(value)
            .map_err(|e| CredentialError::BackendFailure(e.to_string()))
    }

    fn read_secret(&self) -> Result<String, CredentialError> {
        let entry = self.entry()?;
        match entry.get_password() {
            Ok(v) => Ok(v),
            Err(KeyringError::NoEntry) => Err(CredentialError::NotFound),
            Err(e) => Err(CredentialError::BackendFailure(e.to_string())),
        }
    }

    fn delete_secret(&self) -> Result<(), CredentialError> {
        let entry = self.entry()?;
        match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(e) => Err(CredentialError::BackendFailure(e.to_string())),
        }
    }
}

pub fn save_refresh_token_with<B: SecretBackend>(
    backend: &B,
    refresh_token: &str,
) -> Result<(), CredentialError> {
    let trimmed = refresh_token.trim();
    if trimmed.is_empty() {
        return Err(CredentialError::EmptyToken);
    }

    let protected = dpapi::protect(trimmed.as_bytes())
        .map_err(|e| CredentialError::BackendFailure(e.to_string()))?;
    let encoded = format!("{TOKEN_PREFIX}{}", B64.encode(protected));
    backend.write_secret(&encoded)
}

pub fn get_refresh_token_with<B: SecretBackend>(backend: &B) -> Result<String, CredentialError> {
    let stored = backend.read_secret()?;
    let b64_payload = stored
        .strip_prefix(TOKEN_PREFIX)
        .ok_or(CredentialError::Corrupted)?;

    let ciphertext = B64
        .decode(b64_payload)
        .map_err(|_| CredentialError::Corrupted)?;

    let plaintext = dpapi::unprotect(&ciphertext).map_err(|_| CredentialError::Corrupted)?;
    let token = String::from_utf8(plaintext).map_err(|_| CredentialError::Corrupted)?;
    if token.trim().is_empty() {
        return Err(CredentialError::Corrupted);
    }
    Ok(token)
}

pub fn delete_refresh_token_with<B: SecretBackend>(backend: &B) -> Result<(), CredentialError> {
    backend.delete_secret()
}

pub fn has_saved_session_with<B: SecretBackend>(backend: &B) -> Result<bool, CredentialError> {
    match backend.read_secret() {
        Ok(stored) => {
            if !stored.starts_with(TOKEN_PREFIX) {
                return Err(CredentialError::Corrupted);
            }
            Ok(true)
        }
        Err(CredentialError::NotFound) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Persists refresh token into Windows Credential Manager protected with DPAPI.
pub fn save_refresh_token_internal(refresh_token: &str) -> Result<(), String> {
    save_refresh_token_with(&WindowsCredentialManager::default(), refresh_token)
        .map_err(|e| e.to_string())
}

/// Retrieves and DPAPI-unwraps the stored refresh token inside Rust only.
pub fn get_refresh_token_internal() -> Result<String, CredentialError> {
    get_refresh_token_with(&WindowsCredentialManager::default())
}

pub fn delete_refresh_token_internal() -> Result<(), String> {
    delete_refresh_token_with(&WindowsCredentialManager::default()).map_err(|e| e.to_string())
}

pub fn has_saved_session_internal() -> Result<bool, String> {
    match has_saved_session_with(&WindowsCredentialManager::default()) {
        Ok(exists) => Ok(exists),
        Err(CredentialError::Corrupted) => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn save_refresh_token(token: String) -> Result<(), String> {
    save_refresh_token_internal(&token)
}

#[tauri::command]
pub fn delete_refresh_token() -> Result<(), String> {
    delete_refresh_token_internal()
}

#[tauri::command]
pub fn has_saved_session() -> Result<bool, String> {
    has_saved_session_internal()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct MemoryBackend {
        slot: Mutex<Option<String>>,
        fail_access: bool,
    }

    impl MemoryBackend {
        fn new() -> Self {
            Self {
                slot: Mutex::new(None),
                fail_access: false,
            }
        }
    }

    impl SecretBackend for MemoryBackend {
        fn write_secret(&self, value: &str) -> Result<(), CredentialError> {
            if self.fail_access {
                return Err(CredentialError::BackendFailure("locked".into()));
            }
            *self.slot.lock().unwrap() = Some(value.to_string());
            Ok(())
        }

        fn read_secret(&self) -> Result<String, CredentialError> {
            if self.fail_access {
                return Err(CredentialError::BackendFailure("locked".into()));
            }
            self.slot
                .lock()
                .unwrap()
                .clone()
                .ok_or(CredentialError::NotFound)
        }

        fn delete_secret(&self) -> Result<(), CredentialError> {
            if self.fail_access {
                return Err(CredentialError::BackendFailure("locked".into()));
            }
            *self.slot.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn save_get_has_delete_roundtrip_with_dpapi() {
        let backend = MemoryBackend::new();
        assert!(!has_saved_session_with(&backend).unwrap());

        let token = "rt_test_sample_99118822aabb";
        save_refresh_token_with(&backend, token).unwrap();

        let raw_stored = backend.slot.lock().unwrap().clone().unwrap();
        assert!(raw_stored.starts_with(TOKEN_PREFIX));
        assert!(!raw_stored.contains(token), "stored value must never be plaintext");

        assert!(has_saved_session_with(&backend).unwrap());
        assert_eq!(get_refresh_token_with(&backend).unwrap(), token);

        delete_refresh_token_with(&backend).unwrap();
        assert!(!has_saved_session_with(&backend).unwrap());
        assert!(matches!(get_refresh_token_with(&backend), Err(CredentialError::NotFound)));
    }

    #[test]
    fn rejects_empty_and_corrupted_credentials_without_plaintext_fallback() {
        let backend = MemoryBackend::new();
        assert!(matches!(
            save_refresh_token_with(&backend, "   "),
            Err(CredentialError::EmptyToken)
        ));

        // Raw non-dpapi plaintext must be rejected
        backend.write_secret("plaintext_token_attack").unwrap();
        assert!(matches!(
            get_refresh_token_with(&backend),
            Err(CredentialError::Corrupted)
        ));

        // Corrupted DPAPI base64 payload must be rejected
        backend.write_secret("dpapi:v1:invalid_base64!!!").unwrap();
        assert!(matches!(
            get_refresh_token_with(&backend),
            Err(CredentialError::Corrupted)
        ));
    }

    #[test]
    fn handles_inaccessible_backend_safely() {
        let backend = MemoryBackend {
            slot: Mutex::new(None),
            fail_access: true,
        };
        assert!(matches!(
            save_refresh_token_with(&backend, "abc"),
            Err(CredentialError::BackendFailure(_))
        ));
        assert!(matches!(
            has_saved_session_with(&backend),
            Err(CredentialError::BackendFailure(_))
        ));
    }

    #[test]
    fn live_windows_credential_manager_persists_across_instances() {
        let test_account = format!("test_refresh_{}", std::process::id());
        let writer = WindowsCredentialManager::new(CREDENTIAL_SERVICE, &test_account);
        let reader = WindowsCredentialManager::new(CREDENTIAL_SERVICE, &test_account);

        let token = "rt_live_wincred_dpapi_verify_1234567890abcdef";
        save_refresh_token_with(&writer, token).expect("CredWriteW should succeed");
        assert!(has_saved_session_with(&reader).unwrap());
        assert_eq!(get_refresh_token_with(&reader).unwrap(), token);

        delete_refresh_token_with(&reader).expect("CredDeleteW should succeed");
        assert!(!has_saved_session_with(&reader).unwrap());
    }
}
