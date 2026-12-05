# BioShield MFA — End-to-End Test Plan & Measured Performance Benchmarks

**Branch:** `security/p0-remediation`  
**Primary E2E & Failure Suites:** [checkpoint5-infra-e2e.regression.test.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/tests/checkpoint5-infra-e2e.regression.test.ts), [checkpoint4-biometrics.regression.test.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/tests/checkpoint4-biometrics.regression.test.ts), [checkpoint3-lifecycle.regression.test.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/tests/checkpoint3-lifecycle.regression.test.ts), [checkpoint3-webauthn.regression.test.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/tests/checkpoint3-webauthn.regression.test.ts)

---

## 1. End-to-End Coverage Matrix (Mocked vs. Live Integration Boundaries)

| Workflow Area | Tested Paths | Execution Mode |
| :--- | :--- | :--- |
| **Registration & Role Lock** | Public registration default `USER`, escalated `role: 'ADMIN'` blocked (`403`), pre-reg/email OTP, activation | **Real Express + Prisma SQLite** (`checkpoint5-infra-e2e.regression.test.ts`) + live HTTP smoke |
| **Password, TOTP & Recovery** | Argon2 login -> `CHALLENGE_REQUIRED`, TOTP enrollment + verification, same-step TOTP replay rejected (`401`), single-use recovery code generation & verify | **Real Express + Prisma SQLite** (`checkpoint5-infra-e2e`, `checkpoint3-lifecycle`, `e2e-gate`) |
| **Face & Voice Biometrics** | Biometric registration, consent, duplicate `409`, challenge nonces, phrase mismatch (`200 false`), speaker pass (`VOICE_VERIFIED`), 5-strike lockout (`403`) | **Real Live Stack (`verify_voice_fix.js`, `:3000 -> :8080 -> :5000` with Whisper + ECAPA-192)** AND **Jest with mocked Python inference (`checkpoint4-biometrics`, `checkpoint5-infra-e2e`)** |
| **WebAuthn Passkeys** | Registration/auth options, strict origin & RP ID checks, challenge replay lock, passkey revocation (`requireRecentAuthentication`) | **Real Express + Prisma** with mocked WebAuthn assertion fixture (`checkpoint3-webauthn.regression.test.ts`) + live options generation |
| **Sessions & Concurrent Refresh** | HttpOnly `bs_refresh` + `bs_csrf` double submit, single-use rotation, concurrent `Promise.all` refresh race (`[200, 401]`), family revocation, logout / logout-all | **Real Express + Prisma SQLite** (`checkpoint5-infra-e2e.regression.test.ts`, `checkpoint3-lifecycle.regression.test.ts`) |
| **Account & Biometric Deletion** | Stale auth blocked on `DELETE /api/biometric/profile`, recent auth erases templates/challenges/consents and revokes sessions | **Real Express + Prisma SQLite** (`checkpoint4-biometrics.regression.test.ts`) |
| **Infrastructure Failures** | Redis offline (`MemoryStore` 429 fallback + health `DISCONNECTED`), DB error (`/ready` `503`), Biometric `ECONNREFUSED` fail-closed, `BIOMETRIC_SKIP_MODEL_LOAD=1` model-not-ready `503`, malformed configs | **Real fallback & Express probes** (`checkpoint5-infra-e2e`, `test_biometric_service.py`) |

---

## 2. Measured Baseline Latency & Hardware Benchmarks (Observed Live)

**Test Hardware & Environment:**
- **OS / Arch:** `win32 10.0.26300 (x64)`
- **CPU / RAM:** `13th Gen Intel(R) Core(TM) i7-13700H` (`20` logical cores), `15.7 GB` RAM
- **Runtime:** Node `v24.19.0`, Python `3.14.6` CPU inference, SQLite (`bioshield.db`), Redis `OFFLINE (in-memory rate-limit fallback active)`

| Operation Measured | Sample Size (`n`) | Min (ms) | p50 (ms) | p95 (ms) | Avg (ms) | Observed Bottleneck / Notes |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **DB `SELECT 1` (Prisma SQLite)** | `20` | `0.34` | `0.68` | `32.01` | `2.25` | Sub-millisecond steady state |
| **API `GET /live`** | `20` | `2.84` | `4.06` | `120.43` | `10.06` | Fast Express loop + helmet/logger overhead |
| **API `GET /ready`** | `20` | `9.34` | `10.94` | `101.39` | `15.81` | Includes DB query + local HTTP `/ready` probe to `:5000` |
| **Biometric `GET /ready`** | `10` | `3.47` | `4.58` | `8.12` | `4.81` | Python FastAPI health check |
| **Sequential `POST /api/auth/login`** | `5` | `366.29` | `368.76` | `380.39` | `370.60` | Argon2id/bcrypt CPU verification cost (expected security work factor) |
| **Concurrent 5x `POST /api/auth/login`** | `5` parallel | — | — | — | `779.02` total | All 5 returned `200 OK` |
| **Voice Extract (`POST /extract-voice-embedding`, 4s WAV)** | `3` | `5371.72` | `5394.18` | `7103.92` | `5956.61` | Primary bottleneck: CPU Whisper-tiny + SpeechBrain ECAPA-TDNN inference |
| **Redis Operation Latency** | `—` | `—` | `—` | `—` | `N/A` | Redis daemon not running locally during benchmark (`fallback_in_memory` active) |

**Identified Bottlenecks:**
1. CPU-bound Whisper + ECAPA voice inference (`~5.4–7.1s` per 4s clip): should run behind dedicated worker replicas / GPU acceleration in high-concurrency deployments.
2. Password hashing (`~370 ms` per login): intentional Argon2 work factor limits brute-force throughput; isolate heavy inference off the Node API event loop (already separated into Python engine).
