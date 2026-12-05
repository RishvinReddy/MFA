use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

use crate::device::identity::get_or_create_device_identity;
use crate::storage::credentials;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCommandError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub action: Option<String>,
}

pub fn validate_backend_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.contains(char::is_whitespace) || trimmed.contains('@') {
        return Err("Invalid backend URL format".into());
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        return Err("Backend base URL must not contain query parameters or fragments".into());
    }

    if let Some(rest) = trimmed.strip_prefix("https://") {
        if rest.is_empty() {
            return Err("HTTPS backend host is required".into());
        }
        return Ok(trimmed.to_string());
    }

    if let Some(rest) = trimmed.strip_prefix("http://") {
        let host_part = rest.split('/').next().unwrap_or("");
        let host_only = host_part.split(':').next().unwrap_or("").to_ascii_lowercase();
        if host_only == "localhost" || host_only == "127.0.0.1" {
            return Ok(trimmed.to_string());
        }
        return Err(
            "Insecure HTTP is permitted only for loopback development (127.0.0.1 / localhost); use HTTPS for remote servers."
                .into(),
        );
    }

    Err("Backend URL must start with https:// (or http://localhost / http://127.0.0.1 for local dev)".into())
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| format!("Failed creating HTTP client: {e}"))
}

fn format_err_json(status: u16, code: &str, message: String, action: Option<String>) -> String {
    serde_json::to_string(&DesktopCommandError {
        status,
        code: code.to_string(),
        message,
        action,
    })
    .unwrap_or_else(|_| r#"{"status":500,"code":"INTERNAL","message":"Desktop IPC error"}"#.to_string())
}

fn sanitize_token_response(mut payload: Value) -> Result<Value, String> {
    let refresh_token = payload
        .get("refreshToken")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| {
            format_err_json(
                502,
                "MISSING_REFRESH_TOKEN",
                "Backend did not return a desktop refreshToken".into(),
                None,
            )
        })?;

    credentials::save_refresh_token_internal(&refresh_token).map_err(|e| {
        format_err_json(
            500,
            "CREDENTIAL_STORE_ERROR",
            format!("Failed saving refresh token in Windows Credential Manager: {e}"),
            None,
        )
    })?;

    if let Some(obj) = payload.as_object_mut() {
        // Never expose stored refreshToken back into renderer JS state.
        obj.remove("refreshToken");
        obj.insert(
            "tokenTransport".to_string(),
            Value::String("WINDOWS_CREDENTIAL_MANAGER".to_string()),
        );
    }

    Ok(payload)
}

#[tauri::command]
pub async fn desktop_verify_totp_login(
    backend_url: String,
    session_id: String,
    token: String,
) -> Result<Value, String> {
    let base = validate_backend_url(&backend_url)
        .map_err(|m| format_err_json(400, "INVALID_BACKEND_URL", m, None))?;
    let device = get_or_create_device_identity()
        .map_err(|m| format_err_json(500, "DEVICE_ID_ERROR", m, None))?;
    let client = build_http_client().map_err(|m| format_err_json(500, "HTTP_INIT", m, None))?;

    let resp = client
        .post(format!("{base}/api/mfa/totp/verify-login"))
        .header("x-client-type", "DESKTOP")
        .header("x-device-id", &device.device_id)
        .header("x-device-name", &device.device_name)
        .header("x-session-id", session_id.trim())
        .json(&serde_json::json!({ "token": token.trim() }))
        .send()
        .await
        .map_err(|e| format_err_json(503, "NETWORK_ERROR", format!("Backend unreachable: {e}"), None))?;

    let status = resp.status().as_u16();
    let body: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| serde_json::json!({ "message": "Invalid backend JSON response" }));

    if status >= 400 {
        let msg = body
            .get("message")
            .or_else(|| body.get("error").and_then(|e| e.get("message")))
            .and_then(|v| v.as_str())
            .unwrap_or("TOTP verification failed")
            .to_string();
        let action = body
            .get("action")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        return Err(format_err_json(status, "TOTP_VERIFY_FAILED", msg, action));
    }

    sanitize_token_response(body)
}

#[tauri::command]
pub async fn desktop_refresh_session(backend_url: String) -> Result<Value, String> {
    let base = validate_backend_url(&backend_url)
        .map_err(|m| format_err_json(400, "INVALID_BACKEND_URL", m, None))?;
    let device = get_or_create_device_identity()
        .map_err(|m| format_err_json(500, "DEVICE_ID_ERROR", m, None))?;

    let refresh_token = match credentials::get_refresh_token_internal() {
        Ok(rt) => rt,
        Err(credentials::CredentialError::NotFound) => {
            return Err(format_err_json(
                401,
                "NO_SAVED_SESSION",
                "No saved refresh token in Windows Credential Manager".into(),
                None,
            ));
        }
        Err(e) => {
            let _ = credentials::delete_refresh_token_internal();
            return Err(format_err_json(
                401,
                "CREDENTIAL_CORRUPTED",
                format!("Stored desktop credential rejected: {e}"),
                None,
            ));
        }
    };

    let client = build_http_client().map_err(|m| format_err_json(500, "HTTP_INIT", m, None))?;
    let resp = client
        .post(format!("{base}/api/auth/refresh"))
        .header("x-client-type", "DESKTOP")
        .header("x-device-id", &device.device_id)
        .header("x-device-name", &device.device_name)
        .json(&serde_json::json!({ "refreshToken": refresh_token }))
        .send()
        .await
        .map_err(|e| format_err_json(503, "NETWORK_ERROR", format!("Refresh request failed: {e}"), None))?;

    let status = resp.status().as_u16();
    let body: Value = resp
        .json()
        .await
        .unwrap_or_else(|_| serde_json::json!({ "message": "Invalid backend JSON response" }));

    if status == 401 || status == 403 {
        // Clear local credentials immediately on reuse detection, session revocation, or device removal.
        let _ = credentials::delete_refresh_token_internal();
        let msg = body
            .get("message")
            .or_else(|| body.get("error").and_then(|e| e.get("message")))
            .and_then(|v| v.as_str())
            .unwrap_or("Session revoked or refresh token invalid")
            .to_string();
        return Err(format_err_json(
            status,
            "SESSION_REVOKED",
            msg,
            body.get("action").and_then(|v| v.as_str()).map(|s| s.to_string()),
        ));
    }

    if status >= 400 {
        let msg = body
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Refresh error")
            .to_string();
        return Err(format_err_json(status, "REFRESH_FAILED", msg, None));
    }

    sanitize_token_response(body)
}

#[tauri::command]
pub async fn desktop_logout(
    backend_url: String,
    access_token: Option<String>,
) -> Result<(), String> {
    if let (Ok(base), Some(token)) = (validate_backend_url(&backend_url), access_token) {
        if !token.trim().is_empty() {
            if let (Ok(client), Ok(device)) = (build_http_client(), get_or_create_device_identity()) {
                let _ = client
                    .post(format!("{base}/api/auth/logout"))
                    .header("Authorization", format!("Bearer {}", token.trim()))
                    .header("x-client-type", "DESKTOP")
                    .header("x-device-id", &device.device_id)
                    .header("x-device-name", &device.device_name)
                    .json(&serde_json::json!({}))
                    .send()
                    .await;
            }
        }
    }

    credentials::delete_refresh_token_internal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_backend_urls_strictly() {
        assert_eq!(
            validate_backend_url("http://localhost:8080/").unwrap(),
            "http://localhost:8080"
        );
        assert_eq!(
            validate_backend_url("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            validate_backend_url("https://auth.example.com/").unwrap(),
            "https://auth.example.com"
        );

        assert!(validate_backend_url("http://auth.example.com").is_err());
        assert!(validate_backend_url("file:///etc/passwd").is_err());
        assert!(validate_backend_url("javascript:alert(1)").is_err());
        assert!(validate_backend_url("https://user:pass@evil.com").is_err());
        assert!(validate_backend_url("https://auth.example.com?foo=bar").is_err());
    }
}
