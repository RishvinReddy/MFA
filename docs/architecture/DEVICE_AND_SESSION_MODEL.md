# BioShield MFA — Device & Session Model (Checkpoint 6E)

**Branch:** `security/p0-remediation`  
**Scope:** Multi-client session architecture across `WEB`, `DESKTOP`, `EXTENSION`, and `MOBILE`.

---

## 1. Core Persistence Entities (Authoritative SQLite / Prisma Schema)

Every authentication lifecycle invariant is enforced transactionally in the backend database (`User`, `AuthSession`, `RefreshToken`, `TrustedDevice`, `WebAuthnCredential`), remaining fully authoritative even during Redis outages.

| Entity | Primary Keys / Constraints | Key Security Columns | Purpose |
| :--- | :--- | :--- | :--- |
| **`AuthSession`** | `id` (UUID), indexed `[userId]`, `[refreshTokenHash]` | `status`, `isActive`, `trustState`, `continuousState`, `riskLevel`, `clientType`, `deviceId`, `deviceName`, `idleTimeoutSeconds` (`1800`), `expiresAt`, `lastAuthenticatedAt`, `lastActivityAt`, `revokedAt`, `revokedReason` | Tracks login progression, active access validity, continuous-auth state, and idle/absolute expiry. |
| **`RefreshToken`** | `id` (UUID), unique `tokenHash`, indexed `[userId]`, `[sessionId]`, `[familyId]`, `[expiresAt]` | `familyId`, `parentId`, `replacedById`, `clientType`, `deviceId`, `usedAt`, `revokedAt`, `revokeReason` | Implements rotating single-use refresh tokens with cryptographic family reuse detection. |
| **`TrustedDevice`** | `id` (UUID), unique `[userId, deviceHash]` | `deviceHash`, `deviceName`, `clientType`, `userAgent`, `lastIp`, `trustedAt`, `lastSeenAt`, `revokedAt` | Represents a logical enrolled client installation (`WEB`, `DESKTOP`, `EXTENSION`, `MOBILE`). |
| **`WebAuthnCredential`** | `id` (UUID), unique `credentialId`, indexed `[userId]` | `publicKey`, `counter`, `transports`, `deviceName`, `credentialDeviceType`, `backedUp`, `aaguid`, `revokedAt` | Hardware/platform passkey bound to FIDO2 RP ID & origin checks. |

---

## 2. Client Types & Transport Binding (`backend/src/utils/clientContext.ts`)

Clients identify themselves on login, challenge, refresh, and session calls using normalized HTTP headers:

- **`x-client-type`** (or body fallback `clientType`): `'WEB' | 'DESKTOP' | 'EXTENSION' | 'MOBILE'` (defaults to `'WEB'`).
- **`x-device-id`** (optional, max 128 chars): stable installation/device identifier installed by Desktop/Extension/Mobile clients.
- **`x-device-name`** (optional, max 128 chars): human-readable label displayed in `/api/auth/devices` and `/api/auth/sessions` (e.g., `"Windows 11 Desktop Agent"`).
- **`User-Agent`** + **server-observed remote IP**: recorded server-side (never trusted as primary identity without token/session checks).

### Refresh Token & Client-Type Locking
`RefreshTokenService.rotateRefreshToken` enforces client-type affinity:
1. A refresh token issued for `clientType = 'WEB'` uses **`HttpOnly` cookie `bs_refresh`** (path `/api/auth`, `SameSite=Lax`, `Secure` in production) plus double-submit CSRF cookie **`bs_csrf`** matched via constant-time compare against header **`x-csrf-token`**.
2. Native / extension clients (`DESKTOP`, `EXTENSION`, `MOBILE`) receive `tokenTransport: 'BODY'` with JSON `refreshToken` and MUST NOT replay a token across mismatched client types (`WEB` <-> `DESKTOP` blocked).
3. On any `POST /api/auth/refresh`:
   - Existing unrevoked token is atomically claimed (`usedAt` set).
   - If an already-used (`usedAt != null`) or revoked token is re-submitted, the **entire `familyId` + linked `AuthSession`** are revoked immediately (`401 Refresh token reuse detected`).

---

## 3. Session & Continuous Authentication State Machine

```mermaid
stateDiagram-v2
    [*] --> CHALLENGE_REQUIRED: POST /api/auth/login (ACTIVE user)
    CHALLENGE_REQUIRED --> FACE_VERIFIED: POST /api/biometric/verify (face PASS)
    FACE_VERIFIED --> VOICE_VERIFIED: POST /api/biometric/verify (voice PASS)
    VOICE_VERIFIED --> ACTIVE: POST /api/mfa/totp/verify-login (PASS)
    CHALLENGE_REQUIRED --> ACTIVE: POST /api/webauthn/authenticate/verify (PASS)
    FACE_VERIFIED --> ACTIVE: POST /api/webauthn/authenticate/verify (PASS)
    VOICE_VERIFIED --> ACTIVE: POST /api/webauthn/authenticate/verify (PASS)

    ACTIVE --> STEP_UP_REQUIRED: Stale heartbeat (>=75s) or HIGH risk
    ACTIVE --> CHALLENGE_REQUIRED: Biometric CONFLICT during continuous-verify
    ACTIVE --> RESTRICTED: SPOOF_DETECTED during continuous-verify
    ACTIVE --> LOCKED: Abandoned heartbeat (>=150s) or CRITICAL risk

    ACTIVE --> TERMINATED: /logout, /logout-all, idle/abs expiry, reuse detection, or device revoke
    STEP_UP_REQUIRED --> TERMINATED: Revocation / Expiry
    RESTRICTED --> TERMINATED: Revocation / Expiry
    LOCKED --> TERMINATED: Revocation / Expiry
```

### Monotonicity & Heartbeat Rules
1. **Heartbeat Intervals (Server Clock Only):** `continuousVerify` and `requirePrivilegedAction` compute `elapsedSeconds = (serverReceiptTime - session.updatedAt) / 1000` (client-supplied timestamps are ignored for staleness):
   - `< 36s`: nominal heartbeat (`continuousState: 'NORMAL'`).
   - `36s – 74s`: `SESSION_ANOMALY` severity `35` -> `OBSERVE` (`ELEVATED_RISK`).
   - `75s – 149s`: `SESSION_ANOMALY` severity `55` -> `STEP_UP_REQUIRED` (`403` on privileged routes).
   - `>= 150s`: `SESSION_ANOMALY` severity `85` -> `LOCKED` (`REVOKED` continuous state).
2. **Monotonic Enforcement (`AdaptiveAuthenticationService`):**
   - A `LOCKED` session stays `LOCKED` (`REVOKED`); background heartbeats cannot self-recover it.
   - A `RESTRICTED` session cannot transition back to `ACTIVE` via background `continuous-verify`.
   - `TERMINATED` sessions and expired sessions (`expiresAt <= now` or `idleTimeoutSeconds` exceeded since `lastActivityAt`) immediately fail JWT + session checks (`401`/`403`).

---

## 4. Device & Session Revocation Propagation

| Trigger Endpoint | Gate | Database Effect |
| :--- | :--- | :--- |
| `POST /api/auth/logout` | `requireActiveSession` | Marks current `AuthSession` `TERMINATED`, revokes linked `RefreshToken` rows, clears `WEB` cookies. |
| `POST /api/auth/logout-all` | `requireActiveSession` | Revokes all active sessions & refresh token families for `req.user.id`. |
| `DELETE /api/auth/sessions/:sessionId` | `requireActiveSession` (owner check) | Terminates specific `AuthSession` owned by `req.user.id`; clears cookies if current session. |
| `POST /api/auth/sessions/revoke-others` | `requireActiveSession` | Terminates every `AuthSession` for `req.user.id` except `req.user.sessionId`. |
| `DELETE /api/auth/devices/:deviceId` | `requireActiveSession` + `requireRecentAuthentication(900)` | Sets `TrustedDevice.revokedAt` and atomically terminates matching active `AuthSession` & `RefreshToken` records in one transaction. |
| `DELETE /api/webauthn/credentials/:credentialId` | `requireActiveSession` + `requireRecentAuthentication(900)` | Soft-revokes passkey (`revokedAt = now`), audited via `WEBAUTHN_CREDENTIAL_REVOKED`. |
| `POST /api/admin/user/:id/force-logout` | `ADMIN`/`PRIMARY_ADMIN` + hierarchy guard + `requirePrivilegedAction` | Terminates all user sessions & deletes user refresh tokens (`PRIMARY_ADMIN` required if target is admin). |
