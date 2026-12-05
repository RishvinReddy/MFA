# BioShield MFA — Biometric Evaluation Protocol

**Implementation:** [eval_biometric_protocol.py](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/biometric-service/eval_biometric_protocol.py)

---

## 1. Purpose & Integrity Rules

This protocol governs how Face, Voice, and Multimodal verification accuracy, latency, and error rates MUST be evaluated:

1. **No Fabricated or Reused Claims:** Historical pilot scores (`0.50` / `0.40` thresholds from earlier repository development) must never be reported as newly measured accuracy on unseen populations.
2. **Strict Data Split Separation:** Training weights (`InsightFace buffalo_l`, `SpeechBrain spkrec-ecapa-voxceleb` pretrained), calibration curves ([calibration.service.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/src/services/calibration.service.ts)), and held-out evaluation sets must remain strictly disjoint. `eval_biometric_protocol.py` refuses manifests unless `"split": "EVALUATION"`.
3. **Consent & Retention Compliance:** Real-user benchmark clips must have documented consent, explicit retention window limits, and immediate deletion upon study completion.
4. **Statistical Uncertainty:** Every FAR and FRR metric is reported alongside exact error counts (`k / n`) and Wilson 95% confidence intervals (`wilson_interval`).

---

## 2. Per-Modality Evaluation Metrics

### Face Verification
- **FAR (False Acceptance Rate):** Impostor pairs scoring `>= FACE_SIMILARITY_THRESHOLD` (`0.50` default).
- **FRR (False Rejection Rate):** Genuine live pairs scoring `< 0.50`.
- **EER (Equal Error Rate):** Threshold point where `FAR ≈ FRR` across `[0.000, 1.000]`.
- **Quality Rejection Rate:** Fraction rejected at `/extract-face` / `/analyze-sequence` (`NO_FACE_DETECTED`, `MULTIPLE_FACES`, `FACE_QUALITY_INSUFFICIENT`, `LIVENESS_SEQUENCE_INCOMPLETE`).
- **Verification Latency:** End-to-end p50 / p95 Node-to-Python round-trip latency (ms).

### Voice Verification
- **FAR / FRR / EER:** Evaluated at `VOICE_SIMILARITY_THRESHOLD` (`0.40` default) separately from ASR phrase match rate (`fuzzyPhraseMatch`).
- **Noise Robustness:** Evaluate genuine FRR stratified across clean speech vs background noise SNRs and recording lengths.
- **PAD Evaluation:** Report phrase-challenge pass/fail separately from synthetic TTS / audio replay susceptibility. Current implementation checks spoken phrase & VAD activity only and **does not** defend against cloned voice replay attacks.

### Multimodal Fusion
- **Strict Conjunction Rule:** Overall FAR/FRR evaluated when both Face AND Voice gates must exceed calibrated thresholds (`MATCH`), explicitly verifying no single failed/contradictory modality passes fusion.
- **Degraded Availability Behavior:** Measure exact fail-closed outcomes when Face or Voice or Python engine is `UNAVAILABLE` (`503` -> zero `ACTIVE` grant).

---

## 3. Running the Evaluator

- **Pipeline Math Sanity Check (Synthetic Toy Scores Only):**
  ```powershell
  python biometric-service/eval_biometric_protocol.py --synthetic-sanity
  ```
- **Real / Consented Held-Out Evaluation Manifest:**
  ```powershell
  python biometric-service/eval_biometric_protocol.py --manifest path/to/eval_manifest.json
  ```
