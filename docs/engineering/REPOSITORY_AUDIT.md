# BioShield MFA — Repository Audit & Baseline Report

**Date:** 2026-12-04  
**Repository:** `bioshield-mfa-2025 v9 31 july` (`origin/main` at commit `2c2960d`)  
**Audit Scope:** Complete static code inspection and baseline build/test execution across `backend/`, `frontend/`, `biometric-service/`, `backend/prisma/`, and root configuration/deployment scripts.  
**Status:** Phase 0 (Checkpoint 1) complete. No application source code has been modified.

---

## 1. Current Architecture

BioShield MFA is structured as a three-tier local-first multimodal authentication prototype:

1. **Frontend (`frontend/`)**: React 19 + TypeScript + Vite 6 single-page application (`port 3000`, proxying `/api` to `http://localhost:8080`, though most services hardcode `http://localhost:8080` and `http://127.0.0.1:5000`).
2. **Backend (`backend/`)**: Express 4 + TypeScript + Prisma ORM (`port 8080`) backed by SQLite (`backend/prisma/bioshield.db`) and optional Redis (`ioredis`). Orchestrates registration, login state machine, biometric proxy calls, adaptive fusion/risk/trust/policy evaluation, TOTP/Email/WebAuthn MFA, admin endpoints, host telemetry, and local AI assistant integration (Ollama).
3. **Biometric Service (`biometric-service/`)**: Python FastAPI + Uvicorn (`port 5000`) hosting InsightFace (`buffalo_l`), SpeechBrain ECAPA-TDNN (`spkrec-ecapa-voxceleb`), HuggingFace `openai/whisper-tiny`, and Silero VAD (`snakers4/silero-vad`).

### Uncommitted Working Tree State at Audit Time
Before any remediation begins, `git status` shows pre-existing uncommitted work:
- **18 modified files** (primarily `backend/src/controllers/ai.controller.ts`, `backend/src/services/localAssistant.service.ts`, and 16 frontend UI/console components including `GlobalSecurityAssistant.tsx`, `OverviewView.tsx`, `voiceVerificationService.ts`).
- **Untracked files** including `backend/tests/test_real_voice_enroll.ts`, 36 files in `backend/uploads/`, `biometric-service/digital_shield.wav`, `biometric-service/dynamic_voice.wav`, and `scratch/`.

---

## 2. Existing Features (Verified Implementation Status)

| Feature Area | Runtime Status | Evidence / Notes |
|---|---|---|
| Password auth + Argon2id + bcrypt migration | **Implemented** | `CryptoService.hashPassword` / `verifyPassword` (`backend/src/services/crypto.service.ts`), 5-attempt lockout in `AuthService.login` (`backend/src/services/auth.service.ts`). |
| Face embedding + active head-turn challenge | **Implemented (with gaps)** | InsightFace `buffalo_l` 512-d embeddings + SCRFD `get_fast` pose tracking (`biometric-service/main.py`, `face_processor.py`), nonce-bound `LivenessChallenge` (`challenge.service.ts`). Lacks true PAD/anti-spoofing beyond static variance. |
| Voice embedding + phrase challenge | **Implemented (with gaps)** | SpeechBrain ECAPA-TDNN 192-d + Silero VAD + Whisper-tiny (`biometric-service/main.py`). `fuzzyPhraseMatch` (`backend/src/utils/similarity.ts`) was changed to exact contiguous matching, breaking 3 unit tests. |
| Adaptive Fusion / Risk / Trust / Policy | **Implemented (calibration frozen)** | `fusion.service.ts`, `risk.service.ts`, `trust.service.ts`, `policy.service.ts`, `adaptiveAuth.service.ts`. Calibration anchors frozen per `DEVELOPMENT_STATUS.md` Section 8. |
| Continuous heartbeat monitoring | **Partially Implemented** | 30s webcam frame loop in `frontend/services/continuousAuthService.ts`, evaluated in `auth.controller.ts:continuousVerify`. Behavioral metrics are hardcoded; `behavioral` payload is ignored server-side. |
| TOTP MFA | **Implemented (insecure storage)** | `speakeasy` + `qrcode` in `auth.service.ts` and `mfa.controller.ts`. Plaintext secret stored in `TotpSecret.secret`. |
| Email OTP (Post-login & Pre-reg) | **Broken / Insecure** | `verifyEmail` crashes due to `utils/kms.ts` vs `CryptoService` mismatch and missing `KMS_SECRET`; `sendPreRegOtp` uses `Math.random()`; frontend/backend pre-reg URLs mismatch. |
| WebAuthn / Passkeys | **Partially Implemented / Broken** | `@simplewebauthn/server` in `webauthn.controller.ts` hardcodes `ORIGIN='http://localhost:5173'`, does not issue session/tokens on login, and frontend `api.ts` calls mismatched route paths. |
| Refresh Token Rotation | **Not Implemented** | `POST /api/auth/refresh` returns HTTP `501`; frontend calls `/api/auth/refresh-token` and stores `refreshToken` in `sessionStorage`. |
| Local Biometric Vault & Profiles | **Insecure Placeholder** | `frontend/services/biometricVault.ts` uses XOR obfuscation in `localStorage`; `localProfileService.ts` stores plaintext `_devPin` in `localStorage`. |
| Forensic Deepfake Analysis | **Stubbed / Broken** | `forensic.routes.ts` omits `multer`; `biometrics.ts:analyzeForensicSample` returns hardcoded `{ isDeepfake: false, confidence: 99 }`. |
| Secure Vault (`/api/vault/decrypt`) | **Simulated** | `vault.controller.ts` returns `"Simulated decrypted binary content blob"`. |
| Admin Dashboard UI | **Unwired** | `frontend/src/admin/*` and `AdminDashboard.tsx` are not routed in `frontend/App.tsx`. |
| Host Diagnostics (`/system-boot`, `/system-persistence`) | **Implemented (Unauthenticated)** | Synchronous `execSync` PowerShell host queries exposed without authentication in `backend/src/routes/index.ts`. |

---

## 3. Authentication Flow (Current Runtime Behavior)

1. **Registration (`POST /api/auth/register`)**: `AuthService.register` validates email/password via `registerSchema` (ignoring or bypassing role control), creates a `User` with `status: 'ACTIVE'`, `emailVerified: true`, and **`role: 'PRIMARY_ADMIN'`** whenever `existingUser` is null, generates a TOTP secret stored both encrypted in `User.mfaSecretEnc` and **plaintext** in `TotpSecret.secret`, and returns a raw `enrollmentToken` + QR data URL.
2. **Login Step 1 (`POST /api/auth/login`)**: Verifies Argon2id/bcrypt password (rehashes bcrypt -> Argon2id on success), enforces 5-attempt / 15-min lockout, and creates an `AuthSession` in `CHALLENGE_REQUIRED`. Returns `sessionId` and `userId` (no JWT yet).
3. **Login Step 2 (`POST /api/biometric/verify` - Face)**: Requires `x-session-id` only (`requireChallengeSession`). Consumes a `LivenessChallenge`, runs `/analyze-sequence` on Python biometric-service, compares 512-d cosine similarity (`>= 0.50`), and forces session status to `FACE_VERIFIED`.
4. **Login Step 3 (`POST /api/biometric/verify` - Voice)**: Requires `x-session-id` only. Consumes a voice `LivenessChallenge`, runs `/extract-voice-embedding`, compares 192-d cosine similarity (`>= 0.40`) + `fuzzyPhraseMatch`, and forces session status to `VOICE_VERIFIED`.
5. **Login Step 4 (`POST /api/mfa/totp/verify-login`)**: Requires `x-session-id` (`VOICE_VERIFIED`). Verifies TOTP against plaintext `TotpSecret.secret`, calls `AuthService.finalizeSession()`, sets session `ACTIVE` (`expiresAt` +7d), stores `refreshTokenHash` on `AuthSession`, and returns `accessToken` + `refreshToken`.
6. **Authenticated Requests**: Middleware (`requireActiveSession`, `requireActiveSessionOrEnrollmentToken`, `requireChallengeSession`) **ignores `Authorization: Bearer <jwt>`** and authenticates solely via `x-session-id` (or `x-enrollment-token`).

---

## 4. Database Entities & Schema Drift

Defined in `backend/prisma/schema.prisma` (SQLite datasource):
- `User`, `EnrollmentToken`, `EnrollmentState`, `BehavioralProfile`, `RefreshToken`, `TotpSecret`, `WebAuthnCredential`, `AuthSession`, `AuditLog`, `SecurityEvent`, `BiometricProfile`, `TrustEvent`, `SecurityConfiguration`, `FusionConfiguration`, `LivenessChallenge`.

**Observed Schema / Migration Issues:**
- **Migration drift**: `LivenessChallenge` exists in `schema.prisma` and `bioshield.db`, but has no migration SQL file under `backend/prisma/migrations/` (only `20260715081813_init` and `20260821065021_sync_schema` exist).
- **Redundant / unused token tables**: Both `RefreshToken` table and `AuthSession.refreshTokenHash` / `previousRefreshTokenHash` exist; neither implements rotation/families.
- **Plaintext secret column**: `TotpSecret.secret` stores plaintext Base32 TOTP secrets.
- **Missing fields**: No `tokenFamily` / `revokedAt` on refresh tokens, no `RecoveryCode` model, no `Device` / `ClientType` model for desktop/extension/mobile, no key-version metadata on encrypted fields, no `expiresAt` enforcement in session middleware, and `User.currentChallenge` is unused dead schema.

---

## 5. Service Dependencies

- **Node.js Backend (`backend/package.json`)**: Express 4.18.2, Prisma 6.19.2, Argon2 0.45.1, Bcrypt 5.1.1, JSONWebToken 9.0.3, `@simplewebauthn/server` 9.0.3, `speakeasy` 2.0.0, `ioredis` 6.0.0, `express-rate-limit` 8.2.1 + `rate-limit-redis` 6.0.1, `helmet` 8.1.0, `multer` 1.4.5-lts.1, `zod` 4.3.6.
- **Frontend (`frontend/package.json`)**: React 19.2.0, React Router 6.30.3, `@simplewebauthn/browser` 13.3.0, Vite 6.2.0, `lucide-react`, `recharts`, `chart.js`. Also has unused server packages (`express`, `pg`, `multer`, `@aws-sdk/client-kms`) duplicated in `frontend/package.json` and root `package.json`.
- **Biometric Service (`biometric-service/requirements.txt`)**: Lists only 7 packages (`fastapi`, `uvicorn`, `python-multipart`, `numpy`, `opencv-python`, `insightface==0.7.3`, `onnxruntime==1.24.2`). **Missing from `requirements.txt`**: `torch`, `torchaudio`, `speechbrain`, `transformers`, `soundfile`, `anyio`, `librosa`, `scipy`, `pillow`.
- **External Runtimes**: Redis (optional at `localhost:6379`; `backend/Redis/` tracks Windows binaries), Ollama (optional local AI), EmailJS HTTPS API (optional).

---

## 6. API Endpoints & Frontend/Backend Mismatches

### Mounted Routes (`backend/src/routes/index.ts` under `/api`)
- `/api/auth`: `POST /register`, `POST /login`, `POST /refresh` (501), `GET /session-status`, `GET /enrollment-status`, `POST /generate-challenge`, `POST /logout`, `POST /continuous-verify`, `GET /me`, `GET /audit`, `GET /ai-telemetry`.
- `/api/mfa`: `POST /totp/setup`, `POST /totp/verify`, `POST /totp/verify-login`, `POST /send-email-code`, `POST /verify-email`, `POST /email/send-pre-reg`, `POST /email/verify-pre-reg`.
- `/api/webauthn` (and alias `/api/auth/webauthn`): `POST /register/options`, `POST /register/verify`, `POST /authenticate/options`, `POST /authenticate/verify`.
- `/api/biometric`: `POST /register`, `POST /validate-voice-sample`, `POST /finalize-voice-enrollment`, `POST /verify`, `POST /revoke`, `GET /stats`.
- `/api/admin`: `GET /overview`, `POST /users`, `GET /users`, `GET /sessions`, `GET /audit`, `DELETE /session/:id`, `PATCH /user/:id/disable`, `PATCH /user/:id/enable`, `POST /user/:id/force-logout`, `POST /user/:id/reset-mfa`, `POST /stats`, `GET /system-health`, `GET /ai-telemetry`.
- `/api/forensics`: `POST /analyze-alert`.
- `/api/vault`: `POST /decrypt`.
- `/api/ai`: `GET /health`, `POST /chat`.
- Unprotected root API routes: `GET /api/system-boot`, `GET /api/system-persistence`.

### Confirmed Contract Mismatches (`frontend/services/api.ts` vs `backend/src/routes/*`)
1. `api.refresh()` calls `POST /api/auth/refresh-token` vs backend `POST /api/auth/refresh`.
2. `api.sendPreRegOtp()` / `verifyPreRegOtp()` call `/api/mfa/send-pre-reg-otp` and `/api/mfa/verify-pre-reg-otp` vs backend `/api/mfa/email/send-pre-reg` and `/api/mfa/email/verify-pre-reg`.
3. `api.webauthn.*` calls `/api/webauthn/register/challenge`, `/api/webauthn/login/challenge`, `/api/webauthn/login/verify` (and wraps body in `{ userId, body: response }`) vs backend `/register/options`, `/authenticate/options`, `/authenticate/verify` (expects `{ userId, response }`).
4. `api.faceLogin()` calls `POST /api/auth/face-login` which does not exist on backend.
5. `api.sendEmailOtp()` and `api.verifyEmailRegistration()` omit `x-session-id` header required by `requireChallengeSession`.

---

## 7. Security Vulnerabilities (Confirmed vs. Suspected)

### A. Confirmed Vulnerabilities (Verified Directly in Source Code)

#### P0 — Critical
1. **Unrestricted `PRIMARY_ADMIN` Privilege Escalation on Public Registration**
   - `backend/src/services/auth.service.ts:34-44`: `register()` sets `role: existingUser ? existingUser.role : "PRIMARY_ADMIN" as any`, `status: "ACTIVE"`, and `emailVerified: true` for any unauthenticated signup.
   - `frontend/components/auth/AccountSetupForm.tsx:15,38`: Sends `role` in registration payload.
2. **Broken Authentication Middleware (JWT Completely Bypassed; `x-session-id` as Sole Credential)**
   - `backend/src/middleware.ts:91-124, 127-208`: `requireActiveSession`, `requireActiveSessionOrEnrollmentToken`, and `requireChallengeSession` only check `x-session-id` (or `x-enrollment-token`) and never call `extractUserFromToken` (defined at line 77, unused).
   - No check on `session.expiresAt`, `user.status !== 'ACTIVE'`, JWT algorithm (`HS256`), `iss`, `aud`, or `session.userId === jwt.id`.
   - `backend/src/authUtils.ts:7`: Hardcoded fallback `REFRESH_SECRET = process.env.REFRESH_SECRET || 'super_refresh_secret_key_change_in_prod'`.
3. **Plaintext TOTP Secret Storage & Cryptographic Key/Cipher Mismatch**
   - `backend/src/services/auth.service.ts:50-54` and `backend/src/controllers/mfa.controller.ts:16-20, 83-85, 196-198`: Store and read plaintext Base32 secrets in `TotpSecret.secret`.
   - `backend/src/controllers/mfa.controller.ts:135`: Calls `../utils/kms` (`aes-256-cbc` with `KMS_SECRET` and **static module-level `iv`** at `backend/src/utils/kms.ts:5`!) on `user.mfaSecretEnc` encrypted by `CryptoService.encryptTemplate` (`aes-256-gcm` with `BIOMETRIC_KEY`).
4. **Hardcoded Biometric API Secret Exposed in Frontend Bundle & Unauthenticated Direct Client Calls**
   - `frontend/services/faceVerificationService.ts:159,227`: Hardcodes `'x-biometric-api-key': 'dev_api_key_override_me'` and calls `http://127.0.0.1:5000` directly.
   - `biometric-service/main.py:133,136`: Defaults `API_KEY` to `"dev_api_key_override_me"` and prints both expected and received keys to stdout.
   - `frontend/vite.config.ts:22-25`: Injects `process.env.GEMINI_API_KEY` into frontend client bundle (`frontend/.env` currently defines `GEMINI_API_KEY`).
5. **Insecure Frontend Biometric Vault & Local Profile PIN Storage**
   - `frontend/services/biometricVault.ts:19-54`: Deterministic XOR obfuscation with static `VAULT_MASTER_KEY_ID` stored in `localStorage`.
   - `frontend/services/localProfileService.ts:117,233,278-283,323`: Stores plaintext `_devPin` and role flags in `localStorage` and authorizes local profile actions via client-set `sessionStorage` flags (`authFlowController.ts:107-157`).
6. **Genuine Biometric Images, Audio Fixtures, Binaries, and Test Malware Tracked in Git**
   - `backend/uploads/` contains **770 tracked files** (sampled files show real JPEG `FF D8 FF E0` images ~67–103 KB); `biometric-service/debug_noface*` contains **84 tracked JPEG frames**; `backend/eicar.com`, `dump.rdb`, `backend/dump.rdb`, and 16 `backend/Redis/*` Windows executables are tracked in git.

#### P1 — High
7. **Unauthenticated System Diagnostic & Persistence Endpoints**
   - `backend/src/routes/index.ts:25-59`: `GET /api/system-boot` and `GET /api/system-persistence` execute PowerShell host queries (`execSync`) and expose hostname, OS, TPM, Defender, BitLocker, and startup persistence inventory to anonymous callers.
8. **Missing Auth Middleware on `/api/biometric/stats` and `/api/ai/chat`**
   - `backend/src/routes/biometric.routes.ts:39`: `authorize(['ADMIN'])` without `requireActiveSession` (`req.user` is undefined, or bypassable if anything populates it; also excludes `PRIMARY_ADMIN`).
   - `backend/src/routes/ai.routes.ts:8`: `POST /api/ai/chat` relies solely on `apiLimiter` and accepts unauthenticated `x-session-id` / `Bearer` parsing inline.
9. **Refresh Token Rotation Unimplemented & Stored in `sessionStorage`**
   - `backend/src/controllers/auth.controller.ts:62-71`: Returns HTTP 501; no token-family tracking, rotation, or reuse detection.
   - `frontend/App.tsx:214`: Stores `refreshToken` in `sessionStorage`.
10. **Session Expiration Not Enforced & Incomplete Revocation**
    - `middleware.ts:104`: Never checks `session.expiresAt` or `session.user.status === 'ACTIVE'`.
    - `admin.controller.ts:183,211`: Sets `status: 'TERMINATED'` without `isActive: false` and `disableUser` does not delete refresh tokens.
11. **Enrollment Token Reuse & Bypass Risks**
    - `middleware.ts:134-137` and `biometric.controller.ts:40-42,150-152,208-210`: Query `enrollmentToken` without `usedAt: null`, never mark tokens as used on individual steps, and `validateVoiceSample` does not reject if token lookup returns null when a valid session was absent (if bypassed). Also `EnrollmentToken` allows `requireActiveSessionOrEnrollmentToken` on `generate-challenge` even for non-ACTIVE users without scoping.
12. **Biometric Lockout Disabled & Replay/Spoof Weaknesses**
    - `backend/src/controllers/biometric.controller.ts:303-311`: Biometric lockout check is commented out (`TEMP: Disable lockout logic...`).
    - `biometric-service/main.py:491`: Liveness anti-spoof relies only on `bbox_var < 0.1 and brightness_var < 0.1` plus 2D landmark yaw threshold (`0.15 rad`), offering no validated presentation-attack or deepfake detection.
    - `biometric-service/main.py:157`: `/health` unconditionally reports `"voiceModel": "ready"` even if `voice_classifier`, `whisper_pipe`, or `vad_model` failed to load (`None`).
13. **WebAuthn Origin Mismatch, IDOR, and Missing Session/Token Issuance**
    - `backend/src/controllers/webauthn.controller.ts:14-15`: Hardcoded `ORIGIN = 'http://localhost:5173'`.
    - `generateAuthenticationOptionsHandler` / `verifyAuthenticationHandler` accept arbitrary `req.body.email` / `req.body.userId` without verifying match against `req.user` / session, and `verifyAuthenticationHandler` returns a placeholder message without calling `finalizeSession()`.
14. **Email OTP Weaknesses & Secret Logging**
    - `backend/src/controllers/mfa.controller.ts:93,240`: Logs generated OTP codes via `logger.debug`.
    - `mfa.controller.ts:234`: Uses `Math.random()` for 6-digit pre-registration OTP.
    - `mfa.controller.ts:79,125`: `sendEmailOtp` and `verifyEmail` trust `req.body.userId` without checking `(req as any).user.id` / `session.userId`.
15. **Hardcoded Synthetic Behavioral Metrics & Ignored Server Telemetry**
    - `frontend/services/continuousAuthService.ts:187-190`: Sends hardcoded `{ mouseVelocityVariance: 0.12, keyFlightTimeVariance: 0.07 }`.
    - `frontend/components/BehavioralLogin.tsx:30-36`: Sends hardcoded `{ typingVariance: 0.12, mousePathEfficiency: 0.87 }`.
    - `backend/src/controllers/auth.controller.ts:316`: Extracts `behavioral` from `req.body` and never validates or passes it to risk/fusion engines.
    - `backend/src/services/adaptiveAuth.service.ts:48-52`: When `stage === 'CONTINUOUS'` and `newEvidence.length === 0 && session.status === 'ACTIVE'`, it forces `fusionResult.identityConfidence = 1.0`, `decision = 'MATCH'`!
16. **Admin Authorization & Self-Modification Flaws**
    - `backend/src/controllers/admin.controller.ts:55`: Hardcodes `mfaEnabled: true` in `getUsers()`.
    - `createUser` allows any `ADMIN` to create `PRIMARY_ADMIN` and defaults missing passwords to `"$argon2id$...dummy$dummy"`.
    - `disableUser` / `forceLogout` / `resetMfa` do not prevent an admin from disabling or demoting themselves, and `resetMfa` leaves `user.mfaSecretEnc` intact.
17. **Forensic Upload & Multer Missing Limits/Validation**
    - `backend/src/routes/forensic.routes.ts:10`: Missing `multer` middleware (causes `req.file` to be undefined).
    - `backend/src/routes/auth.routes.ts:7` and `biometric.routes.ts:7`: Unbounded `multer({ dest: 'uploads/' })` with no `limits` (fileSize/files) and no MIME/magic-byte validation.
18. **Insecure Defaults & CORS / Error Handling Issues**
    - `biometric-service/main.py:125-131`: `allow_origins=["*"]` with `allow_credentials=True`.
    - `backend/src/controllers/biometric.controller.ts:78,98,178`: Temporary uploaded files in `uploads/` are not cleaned up on error paths (`extractFace`/`extractVoice` failure returns before `fs.unlinkSync`).

### B. Suspected / Operational Risks (Require Runtime Verification with Live Services)
1. **Redis Fail-Open Behavior**: `cache.service.ts` returns `null`/`false` when Redis is offline, and `loginLimiter` / `apiLimiter` set `passOnStoreError: true`. When Redis is unavailable, rate limiting and WebAuthn/pre-reg OTP fail open or error inconsistently.
2. **Biometric Service Startup & Dependency Drift**: `biometric-service/venv/pyvenv.cfg` points to `C:\Python314\python.exe` from another host (`C:\Users\Amruth\...`) and `requirements.txt` omits PyTorch/SpeechBrain/Transformers/Soundfile/AnyIO, so fresh installs and Docker builds of `biometric-service` will fail at runtime.
3. **Client-Side Auth Bypass via `sessionStorage` / `parseJwt`**: `frontend/App.tsx:134` decodes JWT claims locally without signature validation, and `authFlowController.ts` gates `/profiles` and `/profiles/add` via `sessionStorage` booleans.
4. **Live Biometric & E2E Tests**: `final-e2e-regression.test.ts` and `phase7d`–`phase8h` tests either require live Python/Redis services or hang when run without `test-runner.js`.

---

## 8. Baseline Build & Test Results (Executed 2026-12-04)

| Check | Command | Observed Result |
|---|---|---|
| Frontend Typecheck | `cd frontend && npx tsc --noEmit` | **PASS** (exit code 0) |
| Frontend Build | `cd frontend && npm run build` | **PASS** (`vite build` succeeded in 14.12s; warning: chunk > 500 kB) |
| Frontend Jest Tests | `cd frontend && npx jest --runInBand` | **FAIL (4/4 suites)** — missing Jest/TypeScript transform config (`jest.config.*`) |
| Backend Typecheck | `cd backend && npx tsc --noEmit` | **PASS** (exit code 0) |
| Backend Offline Jest Subset | `npx jest --runInBand --silent --forceExit --testPathIgnorePatterns="dist\|final-e2e-regression\|phase7d\|phase8\|phase6\|phase5\|phase7\|continuous-auth\|adaptive-auth\|milestone2\|voice-enrollment\|voice-verification\|integration"` | **16/17 suites PASS, 1 FAIL** (`tests/services/similarity.test.ts`: 3 assertions failed). **105/108 tests passed**. Also warns duplicate manual mock `rate-limit-redis` in `dist/`. |
| Backend Full Jest Run | `npm test -- --passWithNoTests --forceExit` / `--runInBand` | **HUNG** after `end-to-end-security.test.ts` inside `final-e2e-regression.test.ts` (timed out / cancelled after >90s). |
| Python Venv Check | `biometric-service\venv\Scripts\python.exe` | **FAIL** — `did not find executable at 'C:\Python314\python.exe'`. System Python 3.12.10 and 3.14.6 lack `fastapi` and ML packages (`venv\Lib\site-packages` holds the packages from the prior host). |

---

## 9. Deployment Limitations

- `docker-compose.yml` has no healthchecks, exposes Redis without authentication/network isolation, exposes `biometric-service` port `5000` publicly, and has no PostgreSQL/production DB configuration (locked to SQLite).
- `biometric-service/Dockerfile` runs `pip install -r requirements.txt` which lacks `torch`, `torchaudio`, `speechbrain`, `transformers`, `soundfile`, `anyio`.
- `start-all.bat` uses fixed `ping` delays instead of `/health` readiness polling and attempts to run `biometric-service\venv\Scripts\python.exe` without validating imports.
- Root `.env.example` does not exist; `backend/.env.example` omits `BIOMETRIC_KEY`, `MASTER_KEY_HEX`, `BIOMETRIC_API_KEY`, `BIOMETRIC_SERVICE_URL`, `CORS_ORIGINS`, and `EMAILJS_*`, and still contains placeholder-like weak strings (`"supersecret"`).

---

## 10. Exact Remediation Roadmap & Files Requiring Changes

### Checkpoint 2 (P0 — Critical Security Fixes)
- **Privilege Escalation & Bootstrap**: `backend/src/services/auth.service.ts`, `backend/src/controllers/auth.controller.ts`, `backend/src/routes/auth.routes.ts`, `backend/src/validators/auth.validator.ts`, `frontend/components/auth/AccountSetupForm.tsx`, `backend/prisma/schema.prisma` (optional bootstrap config / migration).
- **Centralized Auth Middleware & Principal Contract**: `backend/src/middleware.ts`, `backend/src/authUtils.ts`, `backend/src/types/express.d.ts`, plus all route files (`auth.routes.ts`, `mfa.routes.ts`, `webauthn.routes.ts`, `biometric.routes.ts`, `admin.routes.ts`, `forensic.routes.ts`, `vault.routes.ts`, `ai.routes.ts`, `routes/index.ts`).
- **TOTP Encryption & Crypto Consolidation**: `backend/src/services/crypto.service.ts`, `backend/src/utils/kms.ts` (remove/replace insecure CBC static-IV), `backend/src/services/auth.service.ts`, `backend/src/controllers/mfa.controller.ts`, `backend/prisma/schema.prisma` + data migration script for `TotpSecret` -> encrypted ciphertext + key version.
- **Remove Exposed Frontend Secrets & Proxy Biometric Calls**: `frontend/services/faceVerificationService.ts`, `frontend/services/voiceVerificationService.ts`, `frontend/vite.config.ts`, `backend/src/routes/biometric.routes.ts`, `backend/src/controllers/biometric.controller.ts`, `biometric-service/main.py`.
- **Disable/Replace Insecure Local Biometric Vault**: `frontend/services/biometricVault.ts`, `frontend/services/localProfileService.ts`, `frontend/services/authFlowController.ts`.
- **Purge Tracked Biometric Artifacts & Malware/Binaries**: `.gitignore`, remove tracked `backend/uploads/*`, `biometric-service/debug_noface*`, `backend/eicar.com`, `dump.rdb`, `backend/dump.rdb`, `backend/Redis/` (or document local Redis setup).

### Checkpoint 3 (P1 — Auth Lifecycle Completion)
- **Refresh Token Rotation & Cookie/CSRF Support**: `backend/prisma/schema.prisma`, `backend/src/services/auth.service.ts`, `backend/src/controllers/auth.controller.ts`, `frontend/services/api.ts`, `frontend/App.tsx`.
- **WebAuthn, Email OTP, TOTP & Recovery Codes**: `backend/src/controllers/webauthn.controller.ts`, `backend/src/controllers/mfa.controller.ts`, `backend/prisma/schema.prisma`, `frontend/services/api.ts`.
- **Admin, Diagnostics & Forensic Hardening**: `backend/src/controllers/admin.controller.ts`, `backend/src/routes/admin.routes.ts`, `backend/src/routes/index.ts`, `backend/src/routes/forensic.routes.ts`, `backend/src/controllers/forensic.controller.ts`, `backend/src/middlewares/upload.ts` (new shared upload validator).

### Checkpoint 4 (P1 — Biometric & Continuous Auth Hardening)
- `biometric-service/requirements.txt`, `biometric-service/main.py`, `backend/src/controllers/biometric.controller.ts`, `backend/src/services/adaptiveAuth.service.ts`, `backend/src/services/biometric.service.ts`, `frontend/services/continuousAuthService.ts`, `frontend/components/BehavioralLogin.tsx`, `backend/src/behavioral.ts`.

### Checkpoint 5 & 6 (P2 — DB/Redis/Deploy/Testing & Ecosystem Contracts)
- `backend/jest.config.js`, `frontend/jest.config.cjs` (new), `backend/prisma/migrations/*`, `docker-compose.yml`, `.env.example`, `start-all.bat`, `docs/engineering/*`, `docs/architecture/*`, `docs/api/API_CONTRACT.md`, `docs/testing/SECURITY_TEST_MATRIX.md`, `README.md`.
