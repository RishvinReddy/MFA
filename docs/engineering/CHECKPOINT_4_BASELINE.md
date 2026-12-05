# Checkpoint 4 — Biometric & Continuous Authentication Baseline Audit

**Branch:** `security/p0-remediation`  
**Audit Commit Baseline:** `4769c3f` (`main` untouched at `2c2960d`; `stash@{0}` preserved)  
**Audit Date:** 2026-12-04  

---

## 1. Repository & Runtime Verification

- **Git Verification:** Clean working tree on branch `security/p0-remediation` at commit `4769c3f`; `stash@{0}: On main: pre-p0-remediation-backup-2c2960d` intact.
- **Database Preservation:** `bioshield.db` intact at migration `20261204000005` with `677` users, `27` encrypted `TotpSecret` rows, and `343` `AuthSession` rows.
- **Python Environment:**
  - `biometric-service/venv/pyvenv.cfg` references the author's path (`C:\Python314`), while this host has Python `3.12.10` and `3.14.6` installed under `%LOCALAPPDATA%\Programs\Python\`.
  - `biometric-service/venv/Lib/site-packages` contains installed wheels including `insightface-0.7.3`, `onnxruntime-1.24.2`, `opencv_python-4.10.0.84`, `fastapi-0.129.0`, `uvicorn-0.41.0`, `torch-2.13.0+cpu`, `torchaudio-2.11.0+cpu`, `speechbrain-1.1.0`, `transformers-5.15.1`, and `soundfile-0.14.0`, yet `biometric-service/requirements.txt` omits most runtime dependencies (listing only 7 packages).
  - Syntax check `python -m py_compile main.py face_processor.py` passed cleanly with exit code `0`.

---

## 2. Genuine vs. Mocked / Incomplete / Vulnerable Assessment

### A. Face Authentication
- **Genuine:** InsightFace `buffalo_l` (`FaceAnalysis`) 512-D embedding extraction (`face_processor.py`, `main.py:/extract-face`, `/analyze-sequence`), SCRFD landmark-based yaw/pitch/blur estimation (`/analyze-frame`), encrypted AES-256-GCM DB template storage (`CryptoService.encryptTemplate`), server-side cosine similarity (`threshold = 0.50`), and ChallengeService nonce consumption.
- **Vulnerabilities & Gaps:**
  1. **Lockout Bypassed:** `biometric.controller.ts` lines `285–293` commented out the `biometricLockedUntil` enforcement check (`// TEMP: Disable lockout logic for the Phase 9 Repeatability Experiment`), allowing unlimited brute-force attempts even after 5 failures set `biometricLockedUntil`.
  2. **Upload Cleanup & Validation:** `verifyBiometric` does not clean up `files['face']` on early return paths (missing profile, invalid challenge); neither Node nor Python enforces strict magic-byte validation or explicit per-file bounds inside FastAPI handlers.
  3. **No Duplicate / Consent / Ownership Safeguards:** `registerBiometric` has no explicit server-persisted user consent verification and no duplicate-face detection against other accounts; `revokeBiometric` does not require recent authentication (`requireRecentAuthentication`).
  4. **Overstated Anti-Spoofing / PAD:** `BiometricService.extractFace` hardcodes `liveness: true, antiSpoof: true` (`biometric.service.ts:119-120`) on a single frame! `/analyze-sequence` in `main.py` only performs a sequential head-turn yaw check (`±0.15 rad`) plus `bbox_var < 0.1 and brightness_var < 0.1`, AND contains a bug appending `face.bbox` twice to `bboxes` (lines `485` and `491`). This cannot defend against screen replay, recorded video injection, virtual camera injection, or hand-held printed photos.
  5. **Secret/Error Leakage & Dead Code:** `main.py:670-672` contains unreachable code raising internal trace details after `return JSONResponse`, and error responses expose raw Python exception strings (`str(e)`).

### B. Voice Authentication
- **Genuine:** SpeechBrain `speechbrain/spkrec-ecapa-voxceleb` 192-D speaker embeddings, Silero VAD trimming (`speech_duration >= 0.5s`), `openai/whisper-tiny` ASR phrase matching (`fuzzyPhraseMatch`), encrypted centroid storage from 5 enrollment samples (`finalizeVoiceEnrollment`), outlier rejection (`sim < 0.60`), and cosine similarity threshold `0.40`.
- **Vulnerabilities & Gaps:**
  1. **Unbound Sample Tokens (`validateVoiceSample` -> `finalizeVoiceEnrollment`):** Encrypted sample strings returned to the client contain only the raw embedding vector JSON, without binding `userId`, `challengeId`, or expiration (`exp`). A sample token cannot verify ownership or prevent cross-account/stale sample replay.
  2. **Audio Quality & Noise Validation:** Python checks `len(contents) >= 1000` and `speech_duration >= 0.5s`, with no maximum audio size/duration cap, no SNR / clipping / silence-ratio quality rejection, and small fixed 5-phrase challenge list (`VOICE_VOCABULARY`) selected with non-cryptographic `Math.random()`.
  3. **Voice PAD Limitation:** Spoken phrase + speaker similarity checks confirm an active phrase was present, NOT liveness against recorded audio clips or voice-cloning TTS synthesis. No genuine voice PAD exists.

### C. Multimodal Fusion & Adaptive Policy
- **Genuine:** `FusionEngineService` (`fusion.service.ts`) computes quality- and freshness-weighted human/device scores using `EvidenceCalibrator` (`calibration.service.ts`, frozen in Phase 3I) and enforces `SPOOF_DETECTED`, `CONFLICT`, and minimum effective evidence mass (`>= 0.20`). `TrustEngineService` (`trust.service.ts`) implements hysteresis; `RiskEngineService` (`risk.service.ts`) computes exponential time-decay.
- **Vulnerabilities & Gaps:**
  1. **Missing-Evidence Auto-MATCH Bug:** `AdaptiveAuthenticationService.evaluateAuthenticationEvent` (`adaptiveAuth.service.ts:48-52`) forces `identityConfidence = 1.0`, `assuranceLevel = 'HIGH'`, `decision = 'MATCH'` whenever `stage === 'CONTINUOUS' && newEvidence.length === 0 && session.status === 'ACTIVE'`! Missing biometric evidence must **never** be promoted to synthetic `HIGH MATCH`.
  2. **Continuous State Model Alignment:** `TrustEngineService` uses internal states (`TRUSTED`, `OBSERVE`, `CHALLENGE`, `RESTRICTED`, `LOCKED`) without mapping/exposing explicit audit-logged continuous auth states (`NORMAL`, `ELEVATED_RISK`, `STEP_UP_REQUIRED`, `RESTRICTED`, `REVOKED`) or distinguishing `INSUFFICIENT_EVIDENCE` from suspicious anomalies without noisy single-observation revocation.

### D. Behavioral & Continuous Authentication
- **Synthetic/Hardcoded Metrics Found:**
  1. `frontend/components/BehavioralLogin.tsx:30-36` (`buildMetrics()`) fabricates constant values `{ typingVariance: 0.12, mousePathEfficiency: 0.87, interactionTime: (Date.now() % 10000) / 1000 }`.
  2. `frontend/services/continuousAuthService.ts:187-190` fabricates constant values `{ mouseVelocityVariance: 0.12, keyFlightTimeVariance: 0.07 }`, starts background camera capture without explicit consent gating, and `continuousVerify` (`auth.controller.ts:641`) ignores `behavioral` completely while `backend/src/behavioral.ts` sits unused.
  3. `frontend/components/PrivacyVault.tsx` stores consent toggles in frontend mock arrays (`// --- MOCK DATA ---`) with zero backend DB persistence.

### E. Biometric Privacy & Tracked Repository Artifacts
- **Tracked Test/Calibration Data:** `biometric-service/` tracks sample audio files (`dummy1.wav`, `sample_speech.wav`, `challenge_test.mp3`) and precomputed `.npz` embedding/score caches (`phase_3i6_score_cache/*`), plus untracked local `librispeech_data/` and `dummy*_api.wav`.
- **Dashboard Simulations:** `frontend/components/BiometricDashboard.tsx` and `SwarmAuth.tsx` contain synthetic visual demo generators (`Math.random()`).

---

## 3. Baseline Test Run Results

Running the 17 existing biometric, adaptive-auth, and phase test suites prior to Checkpoint 4 modifications yielded:
- **Passed (12 suites):** `adaptive-auth.test.ts`, `voice-enrollment.test.ts`, `calibration.service.test.ts`, `normalized-evidence.test.ts`, `verifyFaceLogic.test.ts`, `phase7c.test.ts`, `phase7d.test.ts`, `phase7f.test.ts`, `phase8a.test.ts`, `phase8d.test.ts`, `phase8e.test.ts`, `phase8f.test.ts`.
- **Failed (5 suites, 10 tests — pre-existing P0/schema incompatibilities):**
  - `phase8h.test.ts` (3 failures): sends standalone `x-session-id` rejected by P0 JWT enforcement.
  - `voice-verification.test.ts`: challenge creation returned `403` because fixture used non-challenge session state.
  - `continuous-auth.test.ts`, `phase5.test.ts`, `phase6.test.ts`: pre-P0 fixtures lacking JWT / `expiresAt` session requirements.
- **Note:** Security controls will **not** be weakened to make legacy fixtures pass.
