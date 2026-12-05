# BioShield MFA — Biometric, Multimodal Fusion & Continuous Authentication Architecture

**Branch:** `security/p0-remediation`  
**Checkpoint:** Checkpoint 4 — Biometric & Continuous Authentication Hardening  

---

## 1. End-to-End Biometric Architecture

BioShield isolates model inference inside the local Python FastAPI engine (`biometric-service/`, port `5000`) while keeping all identity decisions, template encryption, cosine matching, challenge consumption, session state transitions, and lockouts server-authoritative in the Express/Prisma backend (`backend/`, port `8080`). Frontends act strictly as capture clients and never decide authentication outcomes.

```
[Frontend Capture Client]
   │  (JWT Bearer / Challenge Session / Enrollment Token + Uploaded Media + Challenge Nonce)
   ▼
[Express API Backend (:8080)]
   ├── Middleware: JWT + DB AuthSession + CSRF / Challenge Session / Recent-Auth Gate
   ├── File Magic-Byte & Size Validation (`BiometricService.validateUploadedFile`)
   ├── Internal Service Call (`x-biometric-api-key`) ──────────────────────┐
   ├── Challenge Consumption (`ChallengeService.verifyAndConsumeChallenge`) │
   ├── Decrypt Stored AES-256-GCM Template (`CryptoService.decryptTemplate`)│
   ├── Cosine Matching + Thresholds + Phrase Matching (`fuzzyPhraseMatch`)  │
   └── Multimodal Fusion -> Trust Engine -> Policy Engine (OCC Session DB)  │
                                                                            ▼
                                                [Python Biometric Engine (:5000)]
                                                   ├── InsightFace `buffalo_l` (512-D Face)
                                                   ├── SpeechBrain `spkrec-ecapa-voxceleb` (192-D Voice)
                                                   ├── Silero VAD + `openai/whisper-tiny` ASR
                                                   └── Structured Secret-Free Logs + `/live` `/ready`
```

---

## 2. Face Authentication & Presentation Attack Detection (PAD) Scope

- **Enrollment (`POST /api/biometric/register`):**
  - Requires authenticated context (`requireActiveSessionOrEnrollmentToken`), explicit user consent (`ensureBiometricConsent`), image signature/size verification (`<= 10 MB`, JPEG/PNG/WEBP/BMP magic bytes), and liveness challenge validation.
  - Duplicate check (`detectDuplicateBiometric`): compares candidate 512-D ArcFace vector against other accounts (`BIOMETRIC_DUPLICATE_THRESHOLD`, default `0.90`), returning HTTP `409 Conflict` on cross-account match.
  - Template is encrypted with AES-256-GCM (`CryptoService.encryptTemplate`) and persisted in `BiometricProfile.faceTemplate`; `rawEmbedding` is stripped from client responses.
- **Verification (`POST /api/biometric/verify`):**
  - Requires challenge session (`requireChallengeSession`), enforces 5-attempt lockout (`biometricLockedUntil`, 5 minutes), consumes single-use server `LivenessChallenge` (`challengeId`, `nonce`), runs `/analyze-sequence`, validates non-zero finite 512-D vector (`BiometricService.isValidEmbedding`), and checks cosine similarity `>= FACE_SIMILARITY_THRESHOLD` (`0.50` default).
- **Honest PAD Limitations (`padCapability: "HEURISTIC_MOTION_VARIANCE_ONLY"`):**
  - `/analyze-sequence` checks SCRFD keypoint yaw/head-turn progression against the random challenge plus simple bounding-box/brightness variance (`bbox_var`, `brightness_var`).
  - Both `/extract-face` (`pad_capability: "NONE_SINGLE_FRAME"`) and `/analyze-sequence` explicitly set `anti_spoof_verified: false`. BioShield **does not** claim hardware depth sensing or passive PAD against screen replay, high-res video injection, or printed masks.

---

## 3. Voice Authentication & Challenge Phrase Binding

- **Enrollment (`POST /api/biometric/validate-voice-sample` -> `POST /api/biometric/finalize-voice-enrollment`):**
  - Generates cryptographic voice challenges (`ChallengeService` using `crypto.randomInt`).
  - Python `/extract-voice-embedding` checks audio magic bytes (`<= 15 MB`), duration bounds (`1.0s`–`20.0s`), Silero VAD (`speech_duration >= 0.8s`, `speech_ratio >= 0.15`), clipping (`<= 0.15`), RMS (`>= 0.005`), and Whisper transcription + SpeechBrain `spkrec-ecapa-voxceleb` 192-D embedding.
  - `validateVoiceSample` returns a short-lived HMAC/AES-bound signed sample token tied to `userId`, `challengeId`, `exp`, and single-use JTI prevention. `finalizeVoiceEnrollment` requires 5 verified sample tokens, filters outliers (`cosine < 0.60`), checks cross-account duplication (`>= 0.90`), normalizes and encrypts the centroid.
- **Verification (`POST /api/biometric/verify`):**
  - Verifies spoken challenge phrase (`fuzzyPhraseMatch` in `backend/src/utils/similarity.ts`, supporting Whisper digit/homophone canonical forms and bounded edit-distance tolerance while rejecting distinct phrases) AND speaker cosine similarity `>= VOICE_SIMILARITY_THRESHOLD` (`0.40` default).
- **Honest Voice PAD Limitations (`padCapability: "PHRASE_CHALLENGE_ONLY"`):**
  - Dynamic phrase challenge + speaker embedding checks do **not** defend against real-time voice conversion or high-fidelity TTS cloning; no neural spoofing classifier is claimed.

---

## 4. Server-Authoritative Multimodal Fusion & Risk/Policy Model

Handled sequentially by `FusionEngineService` -> `RiskEngineService` -> `TrustEngineService` -> `PolicyEngineService` inside `AdaptiveAuthenticationService`:

1. **Modality Validation & Freshness:** `FusionEngineService.evaluate` rejects out-of-range confidence (`[0, 1]`) or quality (`[0, 100]`), future/expired timestamps, `ERROR`/`UNAVAILABLE`/`INSUFFICIENT_DATA`, low quality (`< 60`), and missing liveness.
2. **Calibration & Weighted Human Score:** Valid evidence is calibrated via frozen `EvidenceCalibrator` and combined with quality & linear freshness weights (`face = 0.6`, `voice = 0.4`, device evidence capped at `0.5` so device signals can never substitute for human biometric identity). Minimum effective human mass (`humanDenominator >= 0.20`) is enforced.
3. **Hard Boundary Rules (No Weak-Factor Override):**
   - Any `isSpoofed` or failed liveness (`< 0.30` / `antiSpoof === false`) forces `decision = 'SPOOF_DETECTED'` (`identityConfidence = 0.0`) -> `RESTRICTED`.
   - Any `FAIL` / `isContradictory` modality forces `decision = 'CONFLICT'` (`identityConfidence = 0.0`) -> step-up required (`REQUIRE_MFA`).
   - Any single weak human modality (`calibratedConfidence < medium`) prevents `MATCH` (`decision = 'LOW_CONFIDENCE'`).
   - Missing evidence (`newEvidence.length === 0`) during passive heartbeats is **never** promoted to synthetic `MATCH`; passive active-session heartbeats rely purely on `RiskEngineService` (`exponential time-decay`).

---

## 5. Continuous Authentication State Machine & Privacy-Safe Behavioral Telemetry

Session transitions use optimistic concurrency control (`updatedAt` OCC) and monotonic escalation (`LOCKED` cannot downgrade; `RESTRICTED` cannot passively recover to `ACTIVE` via heartbeats). State changes emit `CONTINUOUS_STATE_TRANSITION` audit records.

| Continuous State | Trigger Conditions | Policy Action |
| :--- | :--- | :--- |
| `NORMAL` | `ACTIVE` session, `LOW` risk, `TRUSTED` state | `OBSERVE` (`ACTIVE`) |
| `ELEVATED_RISK` | `MEDIUM` risk or `OBSERVE`/`CHALLENGE` trust state | `OBSERVE` (`ACTIVE`, audit logged) |
| `STEP_UP_REQUIRED` | `HIGH` risk, biometric contradiction, or `RESTRICTED` trust | `REQUIRE_MFA` (`STEP_UP_REQUIRED`) |
| `RESTRICTED` | `SPOOF_DETECTED` or OCC exhaustion | `RESTRICT` (`RESTRICTED`) |
| `REVOKED` | `CRITICAL` risk or `LOCKED` trust state | `LOCK` (`LOCKED`) |

**Behavioral Signals (`frontend/services/continuousAuthService.ts`, `frontend/components/BehavioralLogin.tsx`, `backend/src/behavioral.ts`):**
- Only genuine runtime measurements (`interactionTimeMs`, pointer path efficiency/velocity variance, inter-key flight timing deltas) are collected when `behavioralConsent` is enabled.
- Password inputs are explicitly excluded (`type === 'password'`), no typed characters are recorded, insufficient sample counts return `sufficientEvidence: false` (`0` penalty), and `continuousCameraConsent` strictly gates background webcam capture.
