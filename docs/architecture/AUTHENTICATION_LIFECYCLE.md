# BioShield MFA — Authentication Lifecycle Architecture

**Branch:** `security/p0-remediation` (Checkpoint 3 — Authentication Lifecycle Hardening)  
**Scope:** Backend Core (`backend/src/*`, `backend/prisma/*`) and Web Frontend Integration (`frontend/*`)

---

## 1. End-to-End Session & Credential State Machine

```mermaid
stateDiagram-v2
    [*] --> CHALLENGE_REQUIRED: POST /api/auth/login (Argon2id verified)
    [*] --> ENROLLMENT_REQUIRED: POST /api/auth/register (public registration)
    CHALLENGE_REQUIRED --> FACE_VERIFIED: POST /api/biometric/verify (Face Liveness + Embedding)
    FACE_VERIFIED --> VOICE_VERIFIED: POST /api/biometric/verify (Voice Liveness + Embedding)
    VOICE_VERIFIED --> ACTIVE: POST /api/mfa/totp/verify-login (TOTP step-replay checked)
    CHALLENGE_REQUIRED --> ACTIVE: POST /api/webauthn/authenticate/verify (Passkey UV+Counter verified)
    CHALLENGE_REQUIRED --> RECOVERY_REQUIRED: POST /api/mfa/recovery/verify (Single-use hashed recovery code)
    ENROLLMENT_REQUIRED --> ACTIVE: Biometrics + TOTP setup verified
    RECOVERY_REQUIRED --> ACTIVE: TOTP re-enrolled & verified via MFA_RECOVERY token
    ACTIVE --> ACTIVE: POST /api/auth/refresh (Opaque refresh rotation, same familyId)
    ACTIVE --> TERMINATED: Logout / Logout-All / Idle Timeout / Refresh Reuse Detection / Session Revoked
```

---

## 2. Refresh Token Lifecycle (`backend/src/services/refreshToken.service.ts`)

1. **Generation & Storage**
   - Refresh tokens are 256-bit cryptographically random opaque strings (`CryptoService.generateSecureToken(32)`).
   - **Never stored in plaintext** in the database or logged. Only the SHA-256 digest (`RefreshToken.tokenHash` and `AuthSession.refreshTokenHash`) is persisted.
   - Each initial login session mints a unique `familyId` UUID bound strictly to `userId`, `sessionId`, `clientType`, `deviceId`, `deviceName`, `ipAddress`, and `userAgent`.

2. **Atomic Rotation & Concurrency Guard**
   - Every call to `POST /api/auth/refresh` runs inside `prisma.$transaction`:
     - Validates token format (`^[A-Za-z0-9._-]{40,256}$`), hash match, user `ACTIVE` status, bound `AuthSession` active/unrevoked/unexpired/non-idle state, and `clientType` match.
     - Executes conditional `updateMany` (`where: { id, usedAt: null, revokedAt: null, replacedById: null }`) to claim the token atomically.
     - Issues a new 15-minute `HS256` access JWT (preserving original `authTime` and `assuranceLevel`) plus a successor refresh token in the same `familyId`.

3. **Reuse Detection & Family Revocation**
   - If a presented token already has `usedAt !== null`, `replacedById !== null`, or `revokedAt !== null` (including concurrent race collisions where `claimed.count !== 1`):
     - **All** refresh tokens sharing `familyId` are immediately revoked (`REFRESH_TOKEN_REUSE_DETECTED` / `CONCURRENT_REFRESH_REUSE`).
     - The bound `AuthSession` is marked `TERMINATED` / `isActive: false` with `revokedAt`.
     - A `HIGH`-severity `SecurityEvent` and `AuditLog` are committed **before** throwing `401` (`REAUTH_REQUIRED`), preventing transaction rollback from undoing revocation.

---

## 3. Client-Aware Token Transport Strategy

| Client Type | `x-client-type` | Refresh Token Delivery | Refresh Transport | CSRF Protection | Storage Contract |
| --- | --- | --- | --- | --- | --- |
| Web Browser | `WEB` | `Set-Cookie: bs_refresh` (`HttpOnly; SameSite=Lax; Path=/api/auth`) | Cookie only (`raw` omitted from JSON body) | Double-submit `bs_csrf` cookie + `x-csrf-token` header | Never persist refresh tokens in `localStorage` or `sessionStorage` |
| Desktop App | `DESKTOP` | JSON response body (`tokenTransport: "BODY"`) | JSON body `{ refreshToken }` | N/A (non-cookie transport) | OS Keychain / DPAPI / Secret Service |
| Chrome Extension | `EXTENSION` | JSON response body (`tokenTransport: "BODY"`) | JSON body `{ refreshToken }` | N/A (non-cookie transport) | Extension isolated encrypted storage |
| Mobile App | `MOBILE` | JSON response body (`tokenTransport: "BODY"`) | JSON body `{ refreshToken }` | N/A (non-cookie transport) | iOS Keychain / Android Keystore |

---

## 4. WebAuthn / Passkeys (`backend/src/controllers/webauthn.controller.ts`)

- **Origin & RP Configuration:** Uses `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME`, and comma-separated `WEBAUTHN_ORIGIN` allowlist (no wildcard origins; fails closed in production if unset).
- **Challenge Persistence:** Challenges are stored in `WebAuthnChallenge` (SQLite/Prisma, Redis-independent), bound to `userId`, `ceremonyType` (`REGISTRATION` | `AUTHENTICATION`), optional `sessionId`, `rpId`, 5-minute `expiresAt`, and `consumedAt`. Previous unconsumed challenges for the same ceremony are invalidated.
- **Ceremony Enforcement:** `requireUserVerification: true` for both registration and authentication. Replay and concurrent claims are rejected atomically (`updateMany` where `consumedAt: null && expiresAt > now`). Counter regressions trigger `HIGH` `SecurityEvent` alerts and HTTP `401`.
- **Session Issuance:** Successful authentication verifies credential ownership (`revokedAt: null`), updates counter/`lastUsedAt`, and invokes `AuthService.finalizeSession(..., { authMethod: 'PASSWORD_WEBAUTHN', assuranceLevel: 'HIGH' })`.

---

## 5. TOTP, Email OTP, and Account Recovery Lifecycles

- **TOTP (`backend/src/controllers/mfa.controller.ts`):** Encrypted via AES-256-GCM (`CryptoService.encryptTotpSecret`), strict `window: 1` (±30s), atomic per-step `lastUsedStep` replay protection, authenticated rotation (`/totp/rotate/options` -> `/totp/rotate/verify` guarded by `requireRecentAuthentication(900)` + AES-GCM sealed rotation state), and authenticated revocation (`/totp/revoke` requiring password + TOTP + recent auth, forcing re-enrollment if no passkey remains).
- **Email OTP (`backend/src/services/emailOtp.service.ts`):** Cryptographically random 6-digit codes stored exclusively as domain-separated SHA-256 hashes in `EmailOtpChallenge` (completely decoupled from `TotpSecret`). Enforces 5-minute expiry, 3-attempt lockouts, resend cooldown (`EMAIL_OTP_COOLDOWN_SECONDS`), per-account & per-IP rate limits, `PRE_REG` enumeration-resistant uniform `200` responses, and atomic single-use consumption without Redis single-point-of-failure or plaintext OTP logging.
- **Account Recovery (`backend/src/services/recovery.service.ts`):** Generates batches of 10 high-entropy (64-bit) recovery codes formatted `XXXX-XXXX-XXXX-XXXX`, stores salted/domain-separated SHA-256 hashes in `RecoveryCode`, invalidates prior batches on regeneration, requires recent auth in active sessions, displays codes once, and on consumption inside an authenticated challenge session revokes all active sessions + prior TOTP secrets and moves the user into explicit `RECOVERY_REQUIRED` with a 15-minute `MFA_RECOVERY` enrollment token (zero silent MFA bypass).

---

## 6. Session Idle Timeout & Device Inventory

- Active requests passing through `validateJwtAndSession` (`backend/src/middleware.ts`) and token refreshes enforce `idleTimeoutSeconds` (default `1800`s) against `AuthSession.lastActivityAt` and refresh `lastActivityAt` monotonically.
- Recognized clients are tracked in `TrustedDevice` (`userId`, `deviceHash`, `clientType`, `deviceName`, `lastIp`, `lastSeenAt`, `revokedAt`). Revoking a device (`DELETE /api/auth/devices/:deviceId`, requiring recent authentication) terminates all sessions and refresh tokens linked to that device.
