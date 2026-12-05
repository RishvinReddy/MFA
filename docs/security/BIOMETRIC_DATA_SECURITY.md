# BioShield MFA — Biometric Data Security & Privacy Lifecycle

**Branch:** `security/p0-remediation`  
**Schema Migration:** `20261204000006_checkpoint4_biometric_hardening`  

---

## 1. Biometric Data Lifecycle

| Lifecycle Stage | Control Implemented | Enforcement Location |
| :--- | :--- | :--- |
| **1. Collection & Consent** | Granular per-modality consent (`faceConsent`, `voiceConsent`, `behavioralConsent`, `continuousCameraConsent`) stored in `BiometricConsent`; declined/withdrawn consent blocks enrollment and continuous webcam capture (`403`) | `BiometricConsent` table, `biometric.controller.ts` (`ensureBiometricConsent`, `updateBiometricConsent`), `PrivacyVault.tsx`, `continuousAuthService.ts` |
| **2. Enrollment & Deduplication** | Requires authenticated `EnrollmentToken` or active JWT session; enforces cross-account cosine similarity duplicate checks (`BIOMETRIC_DUPLICATE_THRESHOLD`, default `0.90` -> `409 Conflict`) and challenge-bound signed voice sample tokens | `biometric.controller.ts` (`registerBiometric`, `validateVoiceSample`, `finalizeVoiceEnrollment`) |
| **3. Encryption at Rest** | 512-D face vectors and 192-D voice centroids serialized and encrypted using authenticated **AES-256-GCM** (`v1:gcm:...`) with 32-byte server secret (`BIOMETRIC_ENCRYPTION_KEY`) before SQLite persistence | `CryptoService.encryptTemplate` / `decryptTemplate` (`backend/src/services/crypto.service.ts`) |
| **4. Ephemeral Media Processing** | Uploaded camera frames and voice recordings stored strictly in temporary `uploads/` paths and deterministically unlinked inside `finally { cleanupFiles(...) }` blocks after inference | `biometric.controller.ts`, `auth.controller.ts` (`continuousVerify`) |
| **5. Verification & Non-Exposure** | Server-side cosine comparison only; `rawEmbedding` is deleted before API serialization and blocked on `/api/biometric/extract-face`; no templates or biometric PII written to browser `localStorage` | `biometric.controller.ts`, `biometric.service.ts` |
| **6. Ownership & Access Control** | Queries strictly scoped to `req.user.id` derived from validated JWT + DB `AuthSession` or single-use `EnrollmentToken`; voice sample tokens cryptographically bind `userId` and `challengeId` | `middleware.ts`, `biometric.controller.ts`, `challenge.service.ts` |
| **7. Revocation & Erasure** | `POST /api/biometric/revoke` and `DELETE /api/biometric/profile` require recent authentication (`requireRecentAuthentication(900)`); `DELETE /profile` transactionally deletes `BiometricProfile` and `LivenessChallenge`, withdraws consent, resets enrollment flags, revokes all sessions, and logs `BIOMETRIC_DATA_DELETED` | `biometric.routes.ts`, `biometric.controller.ts` |

---

## 2. Key Management & Rotation

- **Template Key:** Configured via `BIOMETRIC_ENCRYPTION_KEY` (validated at startup; never hardcoded or bundled into frontend assets).
- **Internal Service Auth:** Backend-to-Python communication uses `BIOMETRIC_API_KEY` transmitted in the `x-biometric-api-key` header and verified via constant-time `secrets.compare_digest` in `biometric-service/main.py` (never logged in Node or Python logs).
- **Backup & Recovery Guidance:** Encrypted SQLite backups retain ciphertexts encrypted with the historical `BIOMETRIC_ENCRYPTION_KEY`. Pre-P0 database backups must follow the documented upgrade procedure in [DB_MIGRATION_UPGRADE_PROCEDURE.md](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/docs/engineering/DB_MIGRATION_UPGRADE_PROCEDURE.md) before applying Checkpoint 3/4 migrations. Key rotation requires re-encrypting non-null `faceTemplate` and `voiceTemplate` rows with the new key version or requiring user re-enrollment upon `DELETE /api/biometric/profile`.

---

## 3. Repository Artifact Provenance Audit

- **`backend/uploads/`:** Verified clean; contains only `.gitkeep`. Temporary runtime files are unlinked immediately upon request completion.
- **`biometric-service/` tracked calibration fixtures:** Pre-existing repository files (`dummy1..3.wav`, `dummy1..3_api.wav`, `challenge_test.mp3`, `sample_speech.wav`, and `phase_3i6_score_cache/*.npz`) originate from commit `4769c3f` offline calibration scripts (`calibrate_*.py`), not live user enrollments. Zero user webcam photos or production biometric DB dumps are tracked in Git.
