# BioShield Windows Desktop Application Architecture

**Version:** 1.2.0 (`Checkpoint 7`)  
**Workspace:** `bioshield-mfa-2025 v9 31 july/desktop/`  
**Stack:** Tauri v2 (`tauri 2.13`, `wry 0.58`) + Rust (`stable-x86_64-pc-windows-msvc`) + React 19 + TypeScript + Vite 6 + Tailwind CSS v4

---

## 1. Architectural Overview

BioShield Desktop acts as an authenticated native Windows client over the existing **BioShield Enterprise Backend** (`backend/`, Express + Prisma + SQLite/Redis + Python Biometric Service). No duplicate authentication engine or local credential validation database exists on the workstation.

```mermaid
flowchart LR
    UI["React 19 WebView2 UI<br/>(Access Token in Memory Only)"] -->|"Scoped Tauri IPC Commands"| RUST["Rust Native Core<br/>(src-tauri/src)"]
    UI -->|"HTTPS / Loopback REST + x-client-type: DESKTOP"| API["BioShield Backend API (:8080)"]
    RUST -->|"CryptProtectData + keyring"| WCM["Windows Credential Manager<br/>(DPAPI Envelope Refresh Token)"]
    RUST -->|"CryptProtectData"| DEV["%LOCALAPPDATA%\\BioShieldDesktop\\<br/>device_identity.dpapi"]
    RUST -->|"TOTP Verify / Refresh / Logout"| API
    RUST -->|"Read-Only Reg & PowerShell Probes"| OS["Windows 10/11 Host Posture"]
    API --> BIO["Python Biometric AI Service (:5000)"]
    API --> DB["Prisma Auth, Session & Audit DB"]
```

---

## 2. Backend & Client Contract Integration

BioShield Desktop adheres strictly to [AUTHENTICATION_CLIENT_CONTRACT.md](./AUTHENTICATION_CLIENT_CONTRACT.md), [DEVICE_AND_SESSION_MODEL.md](./DEVICE_AND_SESSION_MODEL.md), and [BIOMETRIC_CLIENT_INTEGRATION.md](./BIOMETRIC_CLIENT_INTEGRATION.md):

| Mechanism | Desktop Behavior |
| :--- | :--- |
| **Client Classification** | Sends `x-client-type: DESKTOP` on every API request; backend uses `BODY` token transport rather than browser cookies. |
| **Device Identity** | Sends persistent DPAPI-sealed UUIDv4 in `x-device-id` and `BioShield Desktop (<COMPUTERNAME>)` in `x-device-name`. |
| **CORS Origins** | Backend default fallback permits `http://localhost:1420`, `http://tauri.localhost`, and `https://tauri.localhost`. |
| **Refresh Token Lifecycle** | Intercepted and saved inside Rust (`desktop_verify_totp_login`, `desktop_refresh_session`); stripped before IPC return to JavaScript. |
| **Single-Flight Refresh** | `DesktopApiClient.tryRefreshOnce()` deduplicates concurrent `401` refreshes into one IPC call (`desktop_refresh_session`) and emits `SESSION_EXPIRED` on failure. |
| **Biometric Ceremonies** | Real WebView2 `getUserMedia` camera JPEG capture & Web Audio `16kHz PCM WAV` encoding sent to `/api/biometric/enroll` & `/api/biometric/verify` with single-use nonces. |
| **Continuous Heartbeat** | `DesktopContinuousMonitor` samples keystroke inter-arrival deltas (excluding `type="password"`) and pointer dynamics strictly when `BiometricConsent.behavioralConsent === true`. |

---

## 3. Native Rust Module Layout (`desktop/src-tauri/src/`)

| Module | Responsibility | Exposed Tauri Commands |
| :--- | :--- | :--- |
| `lib.rs` / `main.rs` | Tauri builder and strict command allowlist (`withGlobalTauri: false`). | Registers exactly 10 scoped commands |
| `storage/dpapi.rs` | Windows DPAPI FFI wrapper (`CryptProtectData`, `CryptUnprotectData`, `CRYPTPROTECT_UI_FORBIDDEN`, `LocalFree`). | Internal library module only |
| `storage/credentials.rs` | `WindowsCredentialManager` (`keyring`) + `SecretBackend` trait sealing secrets under `"dpapi:v1:<base64>"`. | `save_refresh_token`, `delete_refresh_token`, `has_saved_session` |
| `device/identity.rs` | CSPRNG UUIDv4 device identity persisted in DPAPI ciphertext under `%LOCALAPPDATA%\BioShieldDesktop\`. | `get_device_identity` |
| `commands/auth.rs` | URL validation (`https://` or loopback HTTP only), native `reqwest` TOTP verify, refresh rotation, and logout revocation. | `desktop_verify_totp_login`, `desktop_refresh_session`, `desktop_logout` |
| `security/posture.rs` | Read-only Windows OS build, Secure Boot, TPM driver presence, Defender, Firewall, and Authenticode signature status. | `get_windows_posture` |
| `security/webauthn_spike.rs` | WebView2 origin vs RP ID compatibility analyzer and `127.0.0.1`-only PKCE S256 loopback spike generator. | `inspect_webauthn_compatibility`, `preview_loopback_pkce_spike` |

---

## 4. Renderer Frontend Structure (`desktop/src/`)

- `services/desktopApi.ts`: In-memory `accessToken` store, strict `validateBackendUrlClient`, timeout-bounded fetch wrapper, single-flight refresh lock, and action-event emitter (`SESSION_EXPIRED`, `STEP_UP_REQUIRED`, `SESSION_LOCKED`, `SESSION_RESTRICTED`).
- `services/tauriBridge.ts`: Typed bridge over `@tauri-apps/api/core` `invoke`, with non-secret browser-preview fallbacks strictly for local UI tests when `__TAURI_INTERNALS__` is absent.
- `services/continuousMonitor.ts`: Privacy-preserving behavioral telemetry timer polling `/api/session/continuous-verify`.
- `components/FaceChallengePanel.tsx` & `components/VoiceChallengePanel.tsx`: Live camera/microphone hardware capture with explicit PAD limitation disclosure banners.
- `pages/WelcomeLoginPages.tsx`, `pages/MfaPages.tsx`, `pages/WorkspacePages.tsx`: Split-panel auth flow, enrollment wizard (Face -> Voice -> TOTP -> Display-once Recovery Codes), and desktop management workspace (Dashboard, Devices, Sessions, Timeline, Consent, Security & Posture).

---

## 5. Passkeys / Windows Hello Integration Path

Direct `navigator.credentials.create/get` calls inside WebView2 under `http://tauri.localhost` conflict with server-side WebAuthn RP ID validation configured for web domains (`localhost` or deployed FQDN). Until an external system-browser `127.0.0.1` loopback PKCE S256 handoff is wired (`security/webauthn_spike.rs`), Windows desktop sign-in uses **Password + Face + Voice + TOTP** and **Recovery Code** flows cleanly, and the UI surfaces passkeys as `PENDING_SYSTEM_BROWSER_BRIDGE`.
