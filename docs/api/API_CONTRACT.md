# BioShield MFA — Authentication & Lifecycle API Contract (Checkpoint 3)

**Base URL:** `http://localhost:8080/api`  
**Common Headers:**
- `Authorization: Bearer <accessToken>` — Required for all active session routes.
- `x-session-id: <sessionId>` — Required for pre-JWT challenge routes; validated against JWT `sessionId` when both are sent.
- `x-enrollment-token: <enrollmentToken>` — Scoped solely to enrollment / MFA recovery completion routes.
- `x-client-type: WEB | DESKTOP | EXTENSION | MOBILE` — Explicit client transport mode (defaults to `WEB`).
- `x-csrf-token: <bs_csrf>` — Required on browser (`WEB`) cookie-backed `POST /api/auth/refresh`.
- `x-device-id`, `x-device-name` — Optional client device identifiers recorded on `AuthSession`, `RefreshToken`, and `TrustedDevice`.

---

## 1. Core Auth & Refresh Endpoints (`/api/auth`)

| Method & Path | Auth Requirement | Request Payload / Headers | Response Contract | Notes |
| --- | --- | --- | --- | --- |
| `POST /api/auth/bootstrap-admin` | Rate-limited + `x-bootstrap-token` | `{ email, password, fullName?, bootstrapToken? }` | `201 { success, userId, role: "PRIMARY_ADMIN", qrCode, enrollmentToken }` | Atomic one-time setup via `SystemBootstrap`. |
| `POST /api/auth/register` | Public + `loginLimiter` | `{ email, password, fullName?, firstName?, lastName? }` | `201 { success, userId, enrollmentToken, qrCode }` | Always assigns `USER`, `ENROLLMENT_REQUIRED`; rejects role/status fields (`403`). |
| `POST /api/auth/login` | Public + `loginLimiter` | `{ email, password, deviceFingerprint?, deviceId?, clientType? }` | `{ success, requiresMfa, sessionId, userId }` or `{ requiresEnrollment, enrollmentToken }` | Pre-MFA `CHALLENGE_REQUIRED` session expires in 15 min. |
| `POST /api/auth/refresh` | Cookie (`bs_refresh` + `x-csrf-token`) for `WEB`; `{ refreshToken }` body for non-browser clients | Body `{}` (`WEB`) or `{ refreshToken }` (`DESKTOP`/`EXTENSION`/`MOBILE`) | `{ success, status, sessionId, accessToken, expiresAt, clientType, tokenTransport, csrfToken?, refreshToken? }` | Rotates refresh token atomically; revokes entire family + session on reuse (`401 REAUTH_REQUIRED`). |
| `POST /api/auth/logout` | `requireActiveSession` | `credentials: include` + Bearer JWT | `200 { success: true }` | Revokes current `AuthSession` + bound `RefreshToken` rows and clears cookies. |
| `POST /api/auth/logout-all` | `requireActiveSession` | Bearer JWT | `200 { success: true, revokedSessions }` | Revokes all active sessions and refresh tokens for the user across all clients. |
| `GET /api/auth/me` | `requireActiveSession` | Bearer JWT | `200 { success: true, user: { id, email, fullName, role, status, emailVerified, mfaEnabled, sessionId, authenticationAssuranceLevel, authenticationTimestamp, clientType, authMethod, createdAt } }` | Authoritative server-verified profile (replaces client JWT claim decoding). |

---

## 2. Session & Recognized Device Endpoints (`/api/auth`)

| Method & Path | Auth Requirement | Request Payload | Response Contract |
| --- | --- | --- | --- |
| `GET /api/auth/sessions` | `requireActiveSession` | — | `200 { success, currentSessionId, sessions: [{ id, status, isActive, isCurrent, clientType, deviceName, ipAddress, userAgent, authMethod, lastAuthenticatedAt, lastActivityAt, expiresAt, revokedAt }] }` |
| `DELETE /api/auth/sessions/:sessionId` (alias `POST /api/auth/sessions/:sessionId/revoke`) | `requireActiveSession` | — | `200 { success, revokedSessionId }` (`404` if not owned by user) |
| `POST /api/auth/sessions/revoke-others` | `requireActiveSession` | — | `200 { success, revokedSessions }` (keeps current session active) |
| `GET /api/auth/devices` | `requireActiveSession` | Query `?includeRevoked=true` | `200 { success, devices, passkeys }` |
| `DELETE /api/auth/devices/:deviceId` | `requireActiveSession` + `requireRecentAuthentication(900)` | — | `200 { success }` (revokes device and terminates matching sessions/tokens) |

---

## 3. MFA Lifecycle Endpoints (`/api/mfa`)

### TOTP
| Method & Path | Auth Requirement | Request Payload | Response Contract |
| --- | --- | --- | --- |
| `POST /api/mfa/totp/setup` | `requireActiveSessionOrEnrollmentToken` | — | `200 { success: true, qr }` (`409` if already active & verified via `ACCESS` session) |
| `POST /api/mfa/totp/verify` | `requireActiveSessionOrEnrollmentToken` + `loginLimiter` | `{ token }` | `200 { success: true, message, isFullyEnrolled }` |
| `POST /api/mfa/totp/verify-login` | `requireChallengeSession` (`VOICE_VERIFIED`) + `loginLimiter` | `{ userId?, token }` + `x-session-id` | Token delivery response (`WEB` sets `HttpOnly` cookie; non-web returns `refreshToken`) |
| `POST /api/mfa/totp/rotate/options` | `requireActiveSession` + `requireRecentAuthentication(900)` + `loginLimiter` | `{ currentToken }` | `200 { success: true, qr, rotationToken, expiresInSeconds }` |
| `POST /api/mfa/totp/rotate/verify` | `requireActiveSession` + `requireRecentAuthentication(900)` + `loginLimiter` | `{ rotationToken, newToken }` | `200 { success: true, message }` |
| `POST /api/mfa/totp/revoke` | `requireActiveSession` + `requireRecentAuthentication(900)` + `loginLimiter` | `{ password, token }` | `200 { success, totpDisabled, mfaEnabled, requiresReenrollment }` |

### Email OTP
| Method & Path | Auth Requirement | Request Payload | Response Contract |
| --- | --- | --- | --- |
| `POST /api/mfa/email/send-pre-reg` | Public + `loginLimiter` | `{ email }` | `200 { success: true, message, cooldownSeconds, expiresInSeconds }` (enumeration-resistant; `429` on cooldown/cap) |
| `POST /api/mfa/email/verify-pre-reg` | Public + `loginLimiter` | `{ email, code }` | `200 { success: true }` / `400` invalid / `429` locked after 3 failed attempts |
| `POST /api/mfa/send-email-code` | `requireChallengeSession` + `loginLimiter` | `{ userId? }` + `x-session-id` | `200 { success: true, cooldownSeconds, expiresInSeconds }` |
| `POST /api/mfa/verify-email` | `requireChallengeSession` + `loginLimiter` | `{ userId?, token }` + `x-session-id` | `200 { success: true, message }` |

### Recovery Codes
| Method & Path | Auth Requirement | Request Payload | Response Contract |
| --- | --- | --- | --- |
| `POST /api/mfa/recovery/generate` | `requireActiveSessionOrEnrollmentToken` (active sessions require recent auth <= 900s) | `{}` | `200 { success: true, codes: string[], batchId, count, displayOnceWarning }` (shown once; revokes previous batch) |
| `GET /api/mfa/recovery/status` | `requireActiveSession` | — | `200 { success: true, remainingCount, totalForLatestBatch, lastGeneratedAt }` |
| `POST /api/mfa/recovery/verify` | `requireChallengeSession` + `loginLimiter` | `{ code }` + `x-session-id` | `200 { success: true, recoveryMode: true, requiresMfaReenrollment: true, enrollmentToken, remainingCodes }` |

---

## 4. WebAuthn / Passkey Endpoints (`/api/webauthn` and alias `/api/auth/webauthn`)

| Method & Path | Auth Requirement | Request Payload | Response Contract |
| --- | --- | --- | --- |
| `POST /api/webauthn/register/options` | `requireActiveSessionOrEnrollmentToken` | — | `PublicKeyCredentialCreationOptionsJSON` |
| `POST /api/webauthn/register/verify` | `requireActiveSessionOrEnrollmentToken` | `{ response, deviceName? }` | `200 { verified: true, success: true, credentialId, deviceName }` |
| `POST /api/webauthn/authenticate/options` | `requireChallengeSession` | `{ email? }` + `x-session-id` | `200 { options, userId }` (`403` on email mismatch) |
| `POST /api/webauthn/authenticate/verify` | `requireChallengeSession` + `loginLimiter` | `{ userId?, response }` + `x-session-id` | Token delivery response (`authMethod: "PASSWORD_WEBAUTHN"`, `verified: true`) |
| `GET /api/webauthn/credentials` | `requireActiveSession` | — | `200 { success: true, credentials }` |
| `DELETE /api/webauthn/credentials/:credentialId` | `requireActiveSession` + `requireRecentAuthentication(900)` | — | `200 { success: true }` |

---

## 5. Frontend Alignment Changes (`frontend/services/api.ts`, `App.tsx`, `UserSettings.tsx`)

1. Aligned all routes in `frontend/services/api.ts`:
   - `/api/auth/refresh` (with `credentials: 'include'`, `x-client-type: WEB`, `x-csrf-token`)
   - `/api/mfa/email/send-pre-reg` and `/api/mfa/email/verify-pre-reg`
   - `/api/mfa/send-email-code` and `/api/mfa/verify-email` (including `x-session-id`)
   - `/api/webauthn/register/options`, `/api/webauthn/register/verify` (preserving `deviceName`), `/api/webauthn/authenticate/options`, `/api/webauthn/authenticate/verify`
2. Removed `sessionStorage.setItem('refreshToken', ...)` and removed client-side `parseJwt()` claim trust in `frontend/App.tsx` (replaced with `api.getMe()` + silent refresh attempt via `api.refresh()`).
3. Removed demo mocks `api.verify` and `api.enroll` from `frontend/services/api.ts`; `PalmScanner.tsx` fails closed when invoked without a backend modality.
4. Wired `UserSettings.tsx` Active Sessions panel directly to `/api/auth/sessions` and `/api/auth/sessions/revoke-others`.
