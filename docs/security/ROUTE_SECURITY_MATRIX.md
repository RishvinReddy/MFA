# BioShield MFA — Complete Backend Route Security Matrix

**Branch:** `security/p0-remediation`  
**Global API Mount:** `/api` (`apiLimiter` -> `2000` / `100` req per `15m` via `ResilientRateLimitStore`, `express.json` max `10mb`, `urlencoded` max `1mb`, Helmet + strict CORS)

---

## 1. Operational Probes (Root Scope — Public, Secret-Free)

| Method & Path | Authentication | Authorization / Gate | Input / Abuse Controls |
| :--- | :--- | :--- | :--- |
| `GET /live` | Public | None | Shallow process liveness (`200 { status: "alive" }`) |
| `GET /ready` | Public | None | Runs DB `SELECT 1`, Redis `getHealth()`, Biometric `/ready`; `200`/`503` without internal keys/URLs |
| `GET /health` | Public | None | DB-checked readiness (`200`/`503`) |

## 2. Authentication & Session Lifecycle (`/api/auth/*`)

| Method & Path | Authentication | Authorization / Middleware | Security Controls |
| :--- | :--- | :--- | :--- |
| `POST /api/auth/bootstrap-admin` | One-time `ADMIN_BOOTSTRAP_TOKEN` | `loginLimiter` (`20/15m`) | Rejected once `SystemBootstrap` exists; `timingSafeEqual` token check |
| `POST /api/auth/register` | Public | `loginLimiter` | Strictly assigns `role: "USER"` (`403` on escalated roles); issues single-use `EnrollmentToken` |
| `POST /api/auth/login` | Public (Email + Password) | `loginLimiter` | Argon2/bcrypt verification, lockout enforcement, issues `CHALLENGE_REQUIRED` session |
| `POST /api/auth/refresh` | Refresh Token (`bs_refresh` cookie for `WEB`, body for native) | Double-submit `bs_csrf` + `x-csrf-token` for `WEB` | Single-use atomic claim, rotation, reuse family revocation, client-type lock |
| `GET /api/auth/session-status` | `x-session-id` (challenge/session) | None | Non-sensitive step/state metadata only |
| `GET /api/auth/enrollment-status` | `requireActiveSessionOrEnrollmentToken` | Owning user only | Returns enrollment completion booleans only |
| `POST /api/auth/generate-challenge` | `requireAuthenticatedContext` | Enrollment token, challenge session, or active JWT | Cryptographic `crypto.randomInt` challenge + DB single-use nonce |
| `POST /api/auth/logout` | `requireActiveSession` | Active JWT + DB session | Revokes session & refresh tokens, clears auth cookies |
| `POST /api/auth/logout-all` | `requireActiveSession` | Active JWT + DB session | Revokes all active sessions & refresh families for user |
| `GET /api/auth/sessions` | `requireActiveSession` | Owning user | Lists user's active/recent sessions |
| `POST /api/auth/sessions/revoke-others` | `requireActiveSession` | Owning user | Revokes all user sessions except current |
| `DELETE/POST /api/auth/sessions/:sessionId(/revoke)` | `requireActiveSession` | Owning user | Ownership check (`userId`); revokes target session |
| `GET /api/auth/devices` | `requireActiveSession` | Owning user | Lists registered `TrustedDevice` entries |
| `DELETE /api/auth/devices/:deviceId` | `requireActiveSession` | `requireRecentAuthentication(900)` | Requires fresh MFA auth (`<= 15m`) |
| `POST /api/auth/continuous-verify` | `requireActiveSession` | Owning user + `BiometricConsent` gating | Server receipt clock, unconsented camera frame discard, behavioral validation, OCC transition |
| `GET /api/auth/me` | `requireActiveSession` | Owning user | Returns user DTO (no hashes/secrets) |
| `GET /api/auth/audit` | `requireActiveSession` | Owning user | User's own redacted `AuditLog` entries |
| `GET /api/auth/ai-telemetry` | `requireActiveSession` | Owning user | User's own sanitized AI security evaluations |

## 3. MFA Lifecycle (`/api/mfa/*`)

| Method & Path | Authentication | Authorization / Middleware | Security Controls |
| :--- | :--- | :--- | :--- |
| `POST /api/mfa/totp/setup` | `requireActiveSessionOrEnrollmentToken` | Owning user | Generates AES-256-GCM encrypted TOTP secret |
| `POST /api/mfa/totp/verify` | `requireActiveSessionOrEnrollmentToken` | `loginLimiter` | Verifies setup code before enabling TOTP |
| `POST /api/mfa/totp/rotate/options` | `requireActiveSession` | `requireRecentAuthentication(900)`, `loginLimiter` | Fresh MFA gate (`<= 15m`) |
| `POST /api/mfa/totp/rotate/verify` | `requireActiveSession` | `requireRecentAuthentication(900)`, `loginLimiter` | Atomic key-version rotation |
| `POST /api/mfa/totp/revoke` | `requireActiveSession` | `requireRecentAuthentication(900)`, `loginLimiter` | Disables TOTP (`ADMIN_RESET_MFA` / user revocation audit) |
| `POST /api/mfa/totp/verify-login` | `requireChallengeSession` | `loginLimiter` | Requires `VOICE_VERIFIED` step completion, blocks same-step replay (`lastUsedStep`), issues final tokens |
| `POST /api/mfa/send-email-code` / `verify-email` | `requireChallengeSession` | `loginLimiter` | CSPRNG OTP, hashed storage, cooldown, 3-attempt cap, single-use |
| `POST /api/mfa/email/send-pre-reg` / `verify-pre-reg` | Public (pre-registration email) | `loginLimiter` | Per-email (5/15m) & per-IP (15/15m) throttles, hashed verification |
| `POST /api/mfa/recovery/generate` | `requireActiveSessionOrEnrollmentToken` | Owning user | Hashes & stores 10 single-use recovery codes |
| `GET /api/mfa/recovery/status` | `requireActiveSession` | Owning user | Remaining unused code count only |
| `POST /api/mfa/recovery/verify` | `requireChallengeSession` | `loginLimiter` | Atomic single-use recovery consumption + recovery enrollment token |

## 4. WebAuthn (`/api/webauthn/*` and `/api/auth/webauthn/*`)

| Method & Path | Authentication | Authorization / Middleware | Security Controls |
| :--- | :--- | :--- | :--- |
| `POST .../register/options` & `register/verify` | `requireActiveSessionOrEnrollmentToken` | Owning user | Strict `WEBAUTHN_ORIGIN` + `WEBAUTHN_RP_ID`, DB challenge consumption |
| `POST .../authenticate/options` & `authenticate/verify` | `requireChallengeSession` | `loginLimiter` (on verify) | Origin/RP/counter checks, promotes `ACTIVE` session + refresh lifecycle |
| `GET .../credentials` | `requireActiveSession` | Owning user | Lists user's registered passkeys |
| `DELETE .../credentials/:credentialId` | `requireActiveSession` | `requireRecentAuthentication(900)` | Recent-auth enforced passkey revocation |

## 5. Biometrics (`/api/biometric/*`)

| Method & Path | Authentication | Authorization / Middleware | Security Controls |
| :--- | :--- | :--- | :--- |
| `GET /api/biometric/health` | Public | None (readiness status only) | Proxies `/ready` capability booleans; `503` when unavailable; no secrets/paths |
| `GET/PUT /api/biometric/consent` | `requireActiveSessionOrEnrollmentToken` | Owning user | Persists granular `BiometricConsent` flags + audit events |
| `POST /api/biometric/analyze-frame` | `requireAuthenticatedContext` | Valid JWT, enrollment token, or active challenge session | `multer` 15MB limit + magic-byte validation + unlink in `finally` |
| `POST /api/biometric/extract-face` | `requireAuthenticatedContext` | Authenticated context | Extracts metrics only; **never** returns `rawEmbedding` |
| `POST /api/biometric/register` | `requireActiveSessionOrEnrollmentToken` | `loginLimiter`, consent gate | `multer` limits + magic bytes + cross-account duplicate rejection (`409`) + AES-GCM |
| `POST /api/biometric/validate-voice-sample` | `requireActiveSessionOrEnrollmentToken` | Consent + audio checks | Returns short-lived HMAC-signed sample token bound to `userId` & `challengeId` |
| `POST /api/biometric/finalize-voice-enrollment` | `requireActiveSessionOrEnrollmentToken` | Token signature + ownership | Requires 5 unique tokens, rejects cross-user/replayed tokens & duplicates (`409`) |
| `POST /api/biometric/verify` | `requireChallengeSession` | `loginLimiter`, 5-strike lockout | Challenge nonce consumption, server-side cosine & phrase check, fail-closed on `503` |
| `POST /api/biometric/revoke` / `DELETE /api/biometric/profile` | `requireActiveSession` | `requireRecentAuthentication(900)` | Transactional template/challenge/consent erasure + full session revocation |
| `GET /api/biometric/stats` | `requireActiveSession` | `requireAdministrator` | Aggregate enrolled count only |

## 6. Administration, Diagnostics, AI, Forensics & Vault

| Method & Path | Authentication | Authorization / Middleware | Security Controls |
| :--- | :--- | :--- | :--- |
| `GET /api/admin/overview`, `users`, `sessions`, `audit`, `system-health`, `metrics`, `ai-telemetry`, `POST /stats` | `requireActiveSession` | `requireAdministrator` (`ADMIN`/`PRIMARY_ADMIN`) | Live DB/Redis/Biometric checks in `system-health`, non-PII counters in `/metrics`, `sessions` strips `refreshTokenHash` |
| `POST /api/admin/users`, `DELETE /session/:id`, `PATCH /user/:id/*`, `POST /user/:id/*` | `requireActiveSession` | `requireAdministrator` + `requirePrivilegedAction` | Role escalation & hierarchy lock (`PRIMARY_ADMIN` required to manage `ADMIN`/`PRIMARY_ADMIN`), `404` on unknown targets, self-lockout protection |
| `GET /api/system-boot` & `/api/system-persistence` | `requireActiveSession` | `requireAdministrator` | Host diagnostics restricted strictly to administrators |
| `GET /api/ai/health` | Public | None | Ollama availability check (model name/reachability only) |
| `POST /api/ai/chat` | `requireAuthenticatedContext` | `apiLimiter`, authenticated user/session | Isolated read-only user context; bounded Ollama timeout |
| `POST /api/forensics/analyze-alert` | `requireActiveSession` | `requirePrivilegedAction` + `multer` 15MB | `image/*` or `audio/*` magic-byte check, filename sanitization, SHA-256 chain-of-custody |
| `POST /api/vault/decrypt` | `requireActiveSession` | `requirePrivilegedAction` | Strict alphanumeric `documentId` validation (blocks traversal), audited simulation notice |
