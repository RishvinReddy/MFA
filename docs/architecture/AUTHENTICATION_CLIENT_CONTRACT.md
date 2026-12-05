# BioShield MFA — Unified Authentication Client Contract (Checkpoint 6E)

**Branch:** `security/p0-remediation`  
**Contract Version:** `1.2.0`  
**OpenAPI Reference:** [openapi.yaml](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/docs/api/openapi.yaml)

---

## 1. Purpose & Design Invariants

This contract defines the shared authentication protocol consumed by all BioShield clients (**Web SPA**, **Windows Desktop Agent**, **Chrome Extension**, **Android**, and **iOS**). All security enforcement lives exclusively on the Node/Express backend (`backend/src/`):

1. **No client-trusted security flags:** Client payloads never override `userId`, `role`, `trustState`, `sessionStatus`, biometric similarity, or host telemetry decisions.
2. **Short-lived Access Tokens (`15m`, HS256 JWT):** Claims include `id`, `userId`, `email`, `role` (`USER | ADMIN | PRIMARY_ADMIN`), `sessionId`, `assuranceLevel` (`MULTIFACTOR | HIGH`), `authTime`, `iss: 'bioshield-mfa'`, `aud: 'bioshield-clients'`.
3. **Rotating Refresh Tokens (`7d`) locked to `clientType`:** Single-use rotation with cryptographic reuse detection across `AuthSession` families.
4. **Authoritative Database State:** Session revocation, refresh rotation, TOTP replay counters, and lockouts stay enforceable even during Redis fallback (`MemoryStore` still enforces rate limits).

---

## 2. Client Types & Secure Token Storage Strategy

| Client | `x-client-type` | Refresh Token Transport | Refresh Storage Mechanism | CSRF Protection | Passkey / WebAuthn Binding |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Web SPA** | `WEB` (default) | `HttpOnly` cookie `bs_refresh` (`SameSite=Lax`, path `/api/auth`) | Browser cookie jar (`HttpOnly`; never `localStorage`) | Double-submit `bs_csrf` cookie matched against `x-csrf-token` header | Browser `navigator.credentials` bound to HTTPS `WEBAUTHN_ORIGIN` + `WEBAUTHN_RP_ID` |
| **Windows Desktop** | `DESKTOP` | JSON response `refreshToken` (`tokenTransport: 'BODY'`) | Windows Credential Manager / DPAPI-encrypted store (`CryptProtectData`); access token in memory only | Explicit bearer / body transport (no ambient browser cookies) | Windows Hello via WebView2 / native CTAP2 bridge or system browser OAuth/loopback ceremony matching RP ID |
| **Chrome Extension** | `EXTENSION` | JSON response `refreshToken` (`tokenTransport: 'BODY'`) | `chrome.storage.session` (access token) / WebCrypto-wrapped or native host DPAPI via `connectNative` | Explicit bearer / body transport | Delegated to native Web/Desktop RP ceremony (`chromiumapp` or native host) |
| **Android** | `MOBILE` | JSON response `refreshToken` (`tokenTransport: 'BODY'`) | Android Keystore-backed `EncryptedSharedPreferences` | Explicit bearer / body transport | Android Credential Manager (`assetlinks.json` associated with `WEBAUTHN_RP_ID`) |
| **iOS** | `MOBILE` | JSON response `refreshToken` (`tokenTransport: 'BODY'`) | iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` + optional biometric ACL) | Explicit bearer / body transport | `ASAuthorizationPlatformPublicKeyCredentialProvider` (`apple-app-site-association` for `WEBAUTHN_RP_ID`) |

---

## 3. Authentication & Token Rotation Sequence Flows

### 3.1 Multi-Stage Login & MFA Flow (`WEB`, `DESKTOP`, `EXTENSION`, `MOBILE`)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (WEB / DESKTOP / MOBILE / EXT)
    participant API as BioShield Backend (/api)
    participant AI as Python Biometric Engine (:5000)

    C->>API: POST /api/auth/login (email, password, x-client-type, x-device-id, x-device-name)
    alt Enrollment Incomplete
        API-->>C: 200 { requiresEnrollment: true, enrollmentToken }
        Note over C,API: Client enrolls via x-enrollment-token on /api/biometric/* & /api/mfa/*
    else Enrolled User
        API-->>C: 200 { requiresMfa: true, sessionId }
    end

    par Option A: Biometric + TOTP Path
        C->>API: POST /api/auth/generate-challenge?type=FACE (x-session-id)
        API-->>C: 200 { challengeId, nonce, sequence }
        C->>API: POST /api/biometric/verify (x-session-id, challengeId, nonce, face[])
        API->>AI: Liveness & 512-d InsightFace embedding extraction
        AI-->>API: Embeddings + quality metrics
        API-->>C: 200 { success: true, next: "VOICE" } (session -> FACE_VERIFIED)
        C->>API: POST /api/auth/generate-challenge?type=VOICE (x-session-id)
        C->>API: POST /api/biometric/verify (x-session-id, challengeId, nonce, voice)
        API-->>C: 200 { success: true, next: "MFA" } (session -> VOICE_VERIFIED)
        C->>API: POST /api/mfa/totp/verify-login (x-session-id, x-client-type, token)
        API-->>C: 200 { accessToken, expiresAt, sessionId, refreshToken|bs_refresh }
    and Option B: Password + Passkey (WebAuthn)
        C->>API: POST /api/webauthn/authenticate/options (x-session-id)
        API-->>C: 200 { options }
        C->>API: POST /api/webauthn/authenticate/verify (x-session-id, x-client-type, response)
        API-->>C: 200 { verified: true, accessToken, sessionId, refreshToken|bs_refresh }
    end
```

### 3.2 Refresh Rotation, Reuse Detection & Device Revocation

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant API as POST /api/auth/refresh

    C->>API: WEB: Cookie(bs_refresh) + Header(x-csrf-token)<br/>NATIVE: Header(x-client-type) + Body({ refreshToken })
    alt Valid unused refresh token & matching clientType
        API-->>C: 200 New accessToken + rotated refreshToken (old token marked usedAt)
    else Replayed / Revoked Refresh Token
        API-->>C: 401/403 Refresh token reuse detected -> ENTIRE token family + AuthSession revoked
    else Device revoked (DELETE /api/auth/devices/:deviceId)
        Note over API: Marks TrustedDevice revoked + terminates all matching AuthSessions & RefreshTokens
    end
```

---

## 4. Standard Headers, Errors & Step-Up Action Codes

### Request Headers
| Header | Usage |
| :--- | :--- |
| `Authorization: Bearer <accessToken>` | Required on all authenticated endpoints (`requireActiveSession`). |
| `x-session-id: <sessionId>` | Required during challenge login (`/api/biometric/verify`, `/api/mfa/totp/verify-login`, `/api/webauthn/authenticate/*`) and session-bound continuous checks. |
| `x-enrollment-token: <token>` | Required during initial enrollment or post-recovery MFA re-enrollment (`/api/biometric/register`, `/api/mfa/totp/setup`, `/api/mfa/recovery/generate`). |
| `x-client-type` | `WEB | DESKTOP | EXTENSION | MOBILE` (enforced for refresh-token affinity). |
| `x-device-id` / `x-device-name` | Device attribution recorded on `AuthSession` & `TrustedDevice`. |
| `x-csrf-token` | Required on `POST /api/auth/refresh` for `WEB` cookie transport (`bs_csrf` double-submit). |

### Standard Error Response Envelope
```json
{
  "success": false,
  "error": {
    "code": 403,
    "message": "Forbidden: Recent authentication required for this operation"
  },
  "action": "STEP_UP_REQUIRED"
}
```
Clients must handle HTTP status + action strings consistently:
- `401 Unauthorized`: Access token missing/expired/invalid -> attempt silent refresh once via `/api/auth/refresh`; if refresh returns `401`/`403`, purge local credentials and return user to login.
- `403` with `action: "STEP_UP_REQUIRED"`: Continuous policy or `requireRecentAuthentication(900)` (>15m since `authTime`) demands fresh MFA/biometric re-authentication.
- `403` with `action: "RESTRICT"` or `"LOCK"`: Session restricted/locked; force re-login.
- `429 Too Many Requests`: Back off according to `RateLimit-*` standard headers.

---

## 5. Desktop Architecture Trade-Off Evaluation (Preparation for Phase 7)

No desktop implementation is started during Checkpoint 6. To unblock Phase 7 immediately without rework, the table below records the framework trade-off against BioShield's requirements:

| Evaluation Criterion | **Electron (Chromium + Node Main Process)** | **Tauri v2 (OS WebView2 + Rust Core)** |
| :--- | :--- | :--- |
| **OS Credential Storage** | Native Node addon or `safeStorage` (DPAPI on Windows) in Main process | Direct `windows-rs` / `keyring` crate DPAPI / Windows Credential Manager in Rust core (`zero` Node runtime exposure) |
| **Host Security Posture Signals (`tpm`, `secureBoot`, `firewall`, `defender`)** | Spawns PowerShell / Node native module | Native Windows COM/WMI + Win32 APIs via Rust (`windows` crate) or scoped signed PowerShell runner |
| **Camera / Mic & Local Biometric Calls** | Bundled Chromium WebRTC (`getUserMedia`) consistent across machines; proxy uploads through main/renderer | Relies on Edge WebView2 on Windows 10/11 (consistent modern Chromium WebRTC support on Windows) |
| **Packaging Size & Attack Surface** | ~100–160 MB installer; Chromium + Node IPC hardening (`contextIsolation: true`, `sandbox: true`) required | ~10–20 MB installer; smaller memory footprint; no embedded Node binary; Rust memory safety for IPC commands |
| **Code Reuse with Existing `frontend/`** | Immediate React + Vite UI embedding (`frontend/dist`) | Immediate React + Vite UI embedding (`frontend/dist`) |
| **Extension Native Messaging Host** | Requires Chromium native-messaging JSON framing wrapper | Single lightweight Rust CLI/IPC sidecar easily registers Chrome `NativeMessagingHosts` on Windows |

**Recommendation for Phase 7 Kickoff:** **Tauri v2** is recommended for Windows Desktop if Edge WebView2 (`>= Win10 21H2 / Win11`) is targeted because of DPAPI/Credential-Manager access, tiny footprint, strict Rust IPC boundary, and natural Chrome Native Messaging bridge — with **Electron (`contextIsolation: true`)** as the fallback if zero-WebView2-dependency self-contained rendering is prioritized. Both consume the **exact same HTTP/JSON contract** defined above (`x-client-type: DESKTOP`, `tokenTransport: BODY`).
