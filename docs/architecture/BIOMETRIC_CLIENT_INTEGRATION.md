# BioShield MFA — Biometric Client Integration Contract (Checkpoint 6E)

**Branch:** `security/p0-remediation`  
**Audience:** Web SPA, Windows Desktop, Chrome Extension, Android, and iOS client teams.

---

## 1. Security Boundary & Honest Capability Disclosures

1. **Zero direct browser/client calls to Python `:5000`:** All clients MUST upload media exclusively to the Node/Express API (`/api/biometric/*` and `/api/auth/continuous-verify`). The Python biometric service listens internally on `:5000` protected by `BIOMETRIC_API_KEY`.
2. **Never trust client biometric scores:** Embedding comparison (InsightFace 512-d cosine similarity `>= 0.50` default via `FACE_SIMILARITY_THRESHOLD`; SpeechBrain ECAPA-TDNN 192-d speaker embedding cosine similarity) and AES-256-GCM template decryption happen strictly on the backend. `rawEmbedding` is stripped from all API responses.
3. **Disclosure — Presentation Attack Detection (PAD):**
   - Face active liveness currently measures **heuristic multi-frame yaw/pitch motion variance and optical landmark/pose checks** — it is **not** a NIST/ISO 30107-3 hardware PAD engine.
   - Voice liveness verifies **random security phrase matching (`fuzzyPhraseMatch`) + speaker embedding similarity + basic audio energy/SNR quality** — it does **not** run acoustic replay/deepfake anti-spoofing.
   - Clients must render this honestly and never claim hardware-certified liveness when consuming these endpoints.

---

## 2. Granular Consent Gate (`BiometricConsent`)

Before sending face, voice, behavioral, or continuous webcam payloads, clients must manage explicit user consent:

- `GET /api/biometric/consent` (`requireActiveSessionOrEnrollmentToken`) -> returns `{ faceConsent, voiceConsent, behavioralConsent, continuousCameraConsent, consentVersion, withdrawnAt }`.
- `PUT /api/biometric/consent` (`requireActiveSessionOrEnrollmentToken`) -> updates any subset of flags or accepts `{ withdrawAll: true }`.
- Biometric enrollment endpoints (`/api/biometric/register`, `/api/biometric/validate-voice-sample`, `/api/biometric/finalize-voice-enrollment`) require either `consentAccepted: "true"` in the request OR previously persisted modality consent (`withdrawnAt === null`).
- If `continuousCameraConsent === false` or `withdrawnAt !== null`, `/api/auth/continuous-verify` immediately unlinks uploaded face frames without running biometric extraction. Similarly, `behavioralConsent === false` disables behavioral scoring.
- `DELETE /api/biometric/profile` (`requireActiveSession` + `requireRecentAuthentication(900)`) permanently deletes `BiometricProfile`, `LivenessChallenge`, withdraws all `BiometricConsent` flags, resets user to `ENROLLMENT_REQUIRED`, and revokes all active sessions.

---

## 3. Upload Validation & Magic-Byte Rules

`multer` enforces up to **15 MB per file** and **31 files max** on `/api/biometric/register` & `/api/biometric/verify` (10 MB / 1 file on `/api/auth/continuous-verify`). Backend `BiometricService.validateUploadedFile` rejects:
- **Images (`IMAGE`):** missing magic bytes (must be valid JPEG `FF D8 FF`, PNG `89 50 4E 47`, or WebP `RIFF...WEBP`) or payload `< 64` bytes.
- **Audio (`AUDIO`):** missing magic bytes (WAV `RIFF...WAVE`, OGG `OggS`, FLAC `fLaC`, WebM/Matroska `1A 45 DF A3`, or MP3 `ID3`/`FF FB`) or payload `< 44` bytes.

---

## 4. Enrollment Flows (`x-enrollment-token` or Active `Bearer` JWT)

### 4.1 Face Enrollment
1. Optionally stream preview frames to `POST /api/biometric/analyze-frame` (`multipart/form-data` field `file`) to guide pose (`yaw`/`pitch`), brightness, sharpness, and `face_count === 1` in the client UI.
2. Submit best frontal frame to `POST /api/biometric/register` (`multipart/form-data`, fields: `consentAccepted: "true"`, `face`: JPEG/PNG/WebP).
3. Backend checks cross-account duplicates (`>= 0.90` `BIOMETRIC_DUPLICATE_THRESHOLD` -> `409 Conflict`) before encrypting & persisting `faceTemplate`.

### 4.2 Five-Sample Phrase-Bound Voice Enrollment
1. Repeat **5 times** (using distinct phrases):
   - Call `POST /api/auth/generate-challenge?type=VOICE` -> `{ challengeId, nonce, phrase, expiresAt }`.
   - Record spoken phrase from microphone and POST `multipart/form-data` (`consentAccepted: "true"`, `challengeId`, `nonce`, `voice`: WAV/WebM/OGG) to `POST /api/biometric/validate-voice-sample`.
   - Backend validates challenge + audio + speech recognition + phrase match, returning an opaque AES-GCM sealed **`sample`** token bound to `(userId, challengeId, expMs)`.
2. Call `POST /api/biometric/finalize-voice-enrollment` with `{ consentAccepted: true, samples: [token1..token5] }`.
   - Rejects duplicate `challengeId` reuse, expired tokens, cross-user tokens, and cross-account duplicate voice embeddings (`409`).
   - Computes centroid template, encrypts with `BIOMETRIC_KEY`, updates `EnrollmentState.voiceEnrolled = true`.

---

## 5. Challenge-Bound Login Verification (`/api/biometric/verify`)

Protected by `requireChallengeSession` (`x-session-id` header referencing an active `CHALLENGE_REQUIRED` or `FACE_VERIFIED` session):

1. **Face Step:**
   - `POST /api/auth/generate-challenge?type=FACE` (`x-session-id`) -> `{ challengeId, nonce, sequence }` (e.g. `["CENTER", "TURN_LEFT", "BLINK"]`).
   - Capture multi-frame sequence and submit `POST /api/biometric/verify` (`x-session-id`, `challengeId`, `nonce`, `face`: up to 30 JPEG frames).
   - Challenge nonce is atomically consumed in DB; cannot be replayed.
   - Returns `{ success: true, status: "FACE_VERIFIED", next: "VOICE", evidences }`.
2. **Voice Step:**
   - `POST /api/auth/generate-challenge?type=VOICE` (`x-session-id`) -> `{ challengeId, nonce, phrase }`.
   - Submit `POST /api/biometric/verify` (`x-session-id`, `challengeId`, `nonce`, `voice`: WAV/WebM/OGG).
   - Returns `{ success: true, status: "VOICE_VERIFIED", next: "MFA", evidences }`.
3. **Lockout & Fail-Closed Handling:**
   - **5 consecutive failed biometric verifications** trigger a **5-minute biometric lockout** (`403`, `lockout: true`, `biometricLockedUntil`).
   - If the Python biometric engine is down (`503`), verification fails closed cleanly (`status: "UNAVAILABLE"`) and **never** advances session state.

---

## 6. Mobile & Desktop Client Capture Guidance

| Platform | Face Capture | Voice Capture | Continuous Heartbeat (`POST /api/auth/continuous-verify`) |
| :--- | :--- | :--- | :--- |
| **Web / Extension** | `MediaDevices.getUserMedia` -> `<canvas>.toBlob('image/jpeg', 0.9)` | `MediaRecorder` / `AudioContext` -> 16 kHz mono WAV (`RIFF/WAVE`) | Every ~20–30s (`presence`, optional `face` JPEG if consented, real `behavioral` keystroke/mouse deltas) |
| **Desktop (Windows)** | WebView2 WebRTC or native `MediaCapture` -> JPEG frames | WASAPI / WebAudio 16 kHz mono WAV | Background heartbeat every ~20–30s; if system sleeps (`>= 150s`), server transitions session to `LOCKED` requiring fresh auth |
| **Android / iOS** | CameraX / `AVCaptureSession` -> JPEG frames (`>= 64 B`, `< 15 MB`) | `AudioRecord` / `AVAudioRecorder` -> 16 kHz PCM WAV | Foreground-only periodic heartbeat every ~25s when active (`403 STEP_UP_REQUIRED` / `LOCK` redirects to re-verify) |
