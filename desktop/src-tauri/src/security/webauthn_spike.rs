use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAuthnDesktopReport {
    pub webview2_origin: String,
    pub native_passkey_status: String,
    pub supported_flows: Vec<String>,
    pub loopback_bind_host: String,
    pub requires_rp_alignment: bool,
    pub reason: String,
    pub next_implementation_plan: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackAuthSpikeParams {
    pub state: String,
    pub code_verifier_sha256_preview: String,
    pub code_challenge: String,
    pub challenge_method: String,
    pub redirect_uri: String,
    pub expires_in_seconds: u64,
    pub bind_address: String,
}

#[derive(Debug)]
pub struct PendingLoopbackCeremony {
    pub state: String,
    pub code_verifier: String,
    pub code_challenge: String,
    pub redirect_uri: String,
    pub created_epoch_secs: u64,
    pub ttl_secs: u64,
    pub consumed: bool,
}

fn current_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_b64url(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn constant_time_str_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn create_loopback_ceremony(port: u16) -> Result<PendingLoopbackCeremony, String> {
    if port < 1024 {
        return Err("Loopback port must be an unprivileged ephemeral port (>= 1024)".into());
    }
    let state = random_b64url(32);
    let code_verifier = random_b64url(48);
    let hash = Sha256::digest(code_verifier.as_bytes());
    let code_challenge = URL_SAFE_NO_PAD.encode(hash);

    Ok(PendingLoopbackCeremony {
        state,
        code_verifier,
        code_challenge,
        redirect_uri: format!("http://127.0.0.1:{port}/auth/callback"),
        created_epoch_secs: current_epoch_secs(),
        ttl_secs: 180,
        consumed: false,
    })
}

pub fn validate_loopback_callback(
    ceremony: &mut PendingLoopbackCeremony,
    bind_host: &str,
    callback_state: &str,
    callback_code: &str,
    now_epoch_secs: u64,
) -> Result<(), String> {
    if bind_host != "127.0.0.1" {
        return Err("Forbidden: Loopback callback listener must bind strictly to 127.0.0.1".into());
    }
    if ceremony.consumed {
        return Err("Rejected: Single-use loopback authentication state already consumed".into());
    }
    if now_epoch_secs.saturating_sub(ceremony.created_epoch_secs) > ceremony.ttl_secs {
        return Err("Expired: Loopback authentication state timed out".into());
    }
    if !constant_time_str_eq(&ceremony.state, callback_state) {
        return Err("Forbidden: OAuth/WebAuthn loopback state mismatch".into());
    }
    if callback_code.trim().len() < 16 {
        return Err("Invalid authorization code in loopback callback".into());
    }
    ceremony.consumed = true;
    Ok(())
}

#[tauri::command]
pub fn inspect_webauthn_compatibility(backend_url: String) -> WebAuthnDesktopReport {
    let origin = if cfg!(debug_assertions) {
        "http://localhost:1420".to_string()
    } else {
        "http://tauri.localhost".to_string()
    };

    WebAuthnDesktopReport {
        webview2_origin: origin,
        native_passkey_status: "PENDING_SYSTEM_BROWSER_BRIDGE".to_string(),
        supported_flows: vec![
            "PASSWORD_FACE_VOICE_TOTP".to_string(),
            "RECOVERY_CODE_RESET".to_string(),
        ],
        loopback_bind_host: "127.0.0.1".to_string(),
        requires_rp_alignment: true,
        reason: format!(
            "Tauri WebView2 renders from a local packaged origin (http://tauri.localhost in release), whereas backend {} validates FIDO2/WebAuthn ceremonies against configured WEBAUTHN_ORIGIN and WEBAUTHN_RP_ID. Direct in-WebView navigator.credentials assertions are rejected by WebAuthn RP ID binding unless executed in the system browser against an HTTPS RP origin with a 127.0.0.1 PKCE loopback handoff.",
            backend_url.trim()
        ),
        next_implementation_plan: vec![
            "1. Register backend one-time desktop handoff exchange endpoint bound to PKCE S256 + single-use 32-byte state.".to_string(),
            "2. Open system default browser to HTTPS WebAuthn origin matching WEBAUTHN_RP_ID.".to_string(),
            "3. Complete Windows Hello passkey assertion in browser and post short-lived code to ephemeral 127.0.0.1 listener.".to_string(),
            "4. Exchange authorization code in Rust for DESKTOP refresh + access tokens stored in Windows Credential Manager.".to_string(),
        ],
    }
}

#[tauri::command]
pub fn preview_loopback_pkce_spike(port: u16) -> Result<LoopbackAuthSpikeParams, String> {
    let ceremony = create_loopback_ceremony(port)?;
    let verifier_hash = URL_SAFE_NO_PAD.encode(Sha256::digest(ceremony.code_verifier.as_bytes()));
    Ok(LoopbackAuthSpikeParams {
        state: ceremony.state,
        code_verifier_sha256_preview: verifier_hash,
        code_challenge: ceremony.code_challenge,
        challenge_method: "S256".to_string(),
        redirect_uri: ceremony.redirect_uri,
        expires_in_seconds: ceremony.ttl_secs,
        bind_address: "127.0.0.1".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_spike_enforces_pkce_state_single_use_and_localhost_bind() {
        let mut c = create_loopback_ceremony(48219).unwrap();
        let valid_state = c.state.clone();
        let t0 = c.created_epoch_secs;

        // Non-127.0.0.1 host blocked
        assert!(validate_loopback_callback(&mut c, "0.0.0.0", &valid_state, "auth_code_1234567890", t0 + 10).is_err());
        // State mismatch blocked
        assert!(validate_loopback_callback(&mut c, "127.0.0.1", "wrong_state", "auth_code_1234567890", t0 + 10).is_err());
        // Expired blocked
        assert!(validate_loopback_callback(&mut c, "127.0.0.1", &valid_state, "auth_code_1234567890", t0 + 200).is_err());
        // Valid callback succeeds once
        assert!(validate_loopback_callback(&mut c, "127.0.0.1", &valid_state, "auth_code_1234567890", t0 + 15).is_ok());
        // Replay blocked
        assert!(validate_loopback_callback(&mut c, "127.0.0.1", &valid_state, "auth_code_1234567890", t0 + 16).is_err());
    }
}
