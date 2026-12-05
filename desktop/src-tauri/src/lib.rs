pub mod commands;
pub mod device;
pub mod security;
pub mod storage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            storage::credentials::save_refresh_token,
            storage::credentials::delete_refresh_token,
            storage::credentials::has_saved_session,
            device::identity::get_device_identity,
            security::posture::get_windows_posture,
            security::webauthn_spike::inspect_webauthn_compatibility,
            security::webauthn_spike::preview_loopback_pkce_spike,
            commands::auth::desktop_verify_totp_login,
            commands::auth::desktop_refresh_session,
            commands::auth::desktop_logout,
        ])
        .run(tauri::generate_context!())
        .expect("error while running BioShield Desktop Tauri application");
}
