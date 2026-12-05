# BioShield Desktop (Windows — Tauri v2)

Native Windows 10/11 desktop authentication client for **BioShield MFA**, built with **Tauri v2**, **React 19**, **TypeScript**, **Vite 6**, **Tailwind CSS v4**, and a security-scoped **Rust** native core.

---

## Key Capabilities & Security Guarantees

1. **Authoritative Single Backend Integration**
   - Connects directly to the existing `backend/` Express + Prisma API (`x-client-type: DESKTOP`, `x-device-id`, `x-device-name`, `tokenTransport: BODY`).
   - Leaves `frontend/` (web SPA on port `3000`) independent and untouched.
   - No second authentication backend or duplicate database.

2. **Hardware-Isolated Refresh Token Storage (DPAPI + Windows Credential Manager)**
   - Refresh tokens received from `/api/mfa/totp/verify-login`, `/api/auth/refresh`, `/api/mfa/recovery/login`, or saved during enrollment are encrypted with Windows DPAPI (`CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN` and application entropy `BioShield-Desktop-DPAPI-v1`) and stored under Windows Credential Manager target `com.bioshield.desktop` (`refresh_token`).
   - `desktop_verify_totp_login`, `desktop_refresh_session`, and `desktop_logout` run inside Rust (`src-tauri/src/commands/auth.rs`) and **strip `refreshToken`** before returning responses to the WebView renderer.
   - There is **no** Tauri command to read raw refresh tokens back into JavaScript (`get_refresh_token` is intentionally internal to Rust).
   - Access tokens are kept strictly in React/client process memory (`DesktopApiClient`) — never written to `localStorage`, `sessionStorage`, or plaintext disk files.

3. **Persistent DPAPI-Sealed Desktop Device Identity**
   - Generates a CSPRNG UUIDv4 `deviceId` sealed via DPAPI at `%LOCALAPPDATA%\BioShieldDesktop\device_identity.dpapi` and sends `BioShield Desktop (<COMPUTERNAME>)` as `x-device-name`.

4. **Strict Tauri v2 Capabilities & CSP**
   - Capabilities (`src-tauri/capabilities/default.json`): `core:default` only (zero shell, arbitrary filesystem, or HTTP plugins).
   - Restrictive CSP in `src-tauri/tauri.conf.json`: blocks remote CDN scripts, `unsafe-eval`, frames, and unauthorized remote origins.

5. **End-to-End Authentication, Biometrics & Continuous Monitoring**
   - Welcome + saved-session restore, Login/Register, Enrollment Wizard (Face + 5-sample Voice + TOTP QR + Display-Once Recovery Codes), Face & Voice verification ceremonies, TOTP login, Recovery-code fallback, Single-flight token refresh with reuse/revocation lockouts, Device Management, Session History, Security Activity Timeline, Consent Settings, and Privacy-Preserving Continuous Heartbeat (never captures password input or raw keystrokes).

6. **Transparent Security Boundaries (No Overclaiming)**
   - Read-only Windows security posture panel (`security/posture.rs`) probes OS build, Secure Boot, TPM driver presence, Defender real-time protection, and Firewall without elevation or claiming hardware TPM attestation/vault sealing.
   - Simulated document vault remains transparently labeled `SIMULATED_BACKEND_ONLY`.
   - WebAuthn / Windows Hello passkeys report `PENDING_SYSTEM_BROWSER_BRIDGE` in WebView2 alongside a `127.0.0.1`-only PKCE S256 loopback spike (`security/webauthn_spike.rs`).

---

## Development & Build Commands

See [DESKTOP_BUILD_AND_RELEASE.md](../docs/engineering/DESKTOP_BUILD_AND_RELEASE.md) for MSVC/Windows SDK setup, dev launch, test execution, and NSIS installer generation.

```powershell
# Run desktop unit & security tests
npm test

# Typecheck & build WebView bundle
npm run build

# Run Rust unit + live Windows Credential Manager & DPAPI tests
cd src-tauri
cargo test -- --nocapture

# Build release executable + NSIS Windows installer
npx tauri build --bundles nsis
```
