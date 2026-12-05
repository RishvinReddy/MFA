# BioShield Desktop Security Model

**Version:** 1.2.0 (`Checkpoint 7`)  
**Platform:** Windows 10 / Windows 11 (`x86_64`, Edge WebView2)

---

## 1. Threat Model & Trust Boundaries

BioShield Desktop separates **untrusted/semi-trusted WebView rendering** from **native OS credential custody**:

1. **Renderer Memory (`React / WebView2`)**
   - Holds short-lived JWT `accessToken`, non-secret UI state, user profile metadata, and ephemeral challenge/enrollment tokens solely in JavaScript heap memory (`DesktopApiClient.accessToken`).
   - **Invariant:** No `accessToken` or `refreshToken` is ever written to `localStorage`, `sessionStorage`, IndexedDB, URL query strings, or disk logs.

2. **Native Credential Broker (`Rust / Windows Credential Manager + DPAPI`)**
   - Refresh tokens live strictly inside the Rust native process during TOTP verification, session refresh, and logout (`src-tauri/src/commands/auth.rs`).
   - Before storage in Windows Credential Manager (`com.bioshield.desktop` / `refresh_token`), tokens are encrypted with Windows DPAPI (`CryptProtectData`, flag `CRYPTPROTECT_UI_FORBIDDEN`, entropy `"BioShield-Desktop-DPAPI-v1"`) and prefixed `"dpapi:v1:"`.
   - Rust strips `refreshToken` from JSON responses before returning `{ accessToken, sessionId, user, tokenTransport: "WINDOWS_CREDENTIAL_MANAGER" }` to JavaScript.
   - **No read command exists:** `get_refresh_token_internal` is private to Rust and never exported via `tauri::generate_handler!`.

3. **Transport & Endpoint Validation**
   - Both Rust (`validate_backend_url`) and TypeScript (`validateBackendUrlClient`) reject credentials embedded in URLs (`user:pass@host`), query strings/fragments, non-HTTP(S) schemes, and plaintext `http://` to non-loopback hosts. Remote deployments require `https://`.
   - Request timeouts (`15s` standard, `35s` biometric uploads) bound hung connections cleanly.

4. **Tauri v2 Least Privilege & CSP**
   - `capabilities/default.json` grants only `"core:default"` on window `"main"`. No `tauri-plugin-shell`, `tauri-plugin-fs`, `tauri-plugin-process`, or broad IPC wildcards exist.
   - `withGlobalTauri` is `false`.
   - CSP (`tauri.conf.json`) restricts `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, and allows connections solely to `'self'` and approved loopback/HTTPS API origins.

5. **Device Identity & Revocation Cascade**
   - `deviceId` is generated via CSPRNG (`Uuid::new_v4()`) rather than spoofing mutable hardware identifiers, sealed under user-scoped DPAPI at `%LOCALAPPDATA%\BioShieldDesktop\device_identity.dpapi`.
   - Revoking a trusted device on `DevicesPage` immediately invalidates its server session and refresh token family; the next API heartbeat/refresh receives `401`/`403`, clears local DPAPI credentials (`delete_refresh_token`), clears in-memory `accessToken`, stops continuous monitoring, and transitions back to `LOGIN`.

6. **Privacy-Preserving Continuous Monitoring**
   - `DesktopContinuousMonitor` halts unless `BiometricConsent` grants consent.
   - Password inputs (`input.type === 'password'`) are explicitly excluded from `keydown` listeners, and only anonymized inter-key timing intervals and aggregate pointer statistics are transmitted.

7. **Read-Only Host Posture & Explicit Capability Disclaimers**
   - Host posture (`security/posture.rs`) runs fixed, zero-argument Registry queries and a fixed non-interactive PowerShell query under standard user privileges (`STANDARD_USER_NO_ELEVATION`).
   - Document decryption (`/api/vault/decrypt`) is explicitly labeled `SIMULATED_BACKEND_ONLY` (not hardware-TPM sealed).
   - Face/voice biometric ceremonies explicitly surface the PAD limitation disclosure (`ISO/IEC 30107 Presentation Attack Detection` has not been externally certified against live physical spoofing).
   - Development binaries are currently **unsigned** (no Authenticode code-signing certificate); SmartScreen/AV posture checks reflect `UNSIGNED_DEV_BINARY` accurately.
