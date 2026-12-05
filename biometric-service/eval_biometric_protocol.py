"""
Reproducible Biometric & Multimodal Evaluation Harness (Checkpoint 4)
--------------------------------------------------------------------
Computes FAR, FRR, EER, Wilson 95% Confidence Intervals, and Quality/Availability behavior
from an explicitly supplied dataset (never fabricates accuracy metrics).

Usage (with real/consented held-out evaluation split manifest JSON):
  python eval_biometric_protocol.py --manifest path/to/eval_manifest.json

Usage (with explicit synthetic score distribution sanity check):
  python eval_biometric_protocol.py --synthetic-sanity
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path
from typing import Dict, List, Tuple


def wilson_interval(k: int, n: int, z: float = 1.96) -> Tuple[float, float]:
    if n <= 0:
        return (0.0, 1.0)
    p = k / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + (z * z) / (4.0 * n)) / n)) / denom
    return (max(0.0, round(center - half, 4)), min(1.0, round(center + half, 4)))


def compute_metrics_at_threshold(genuine_scores: List[float], impostor_scores: List[float], threshold: float) -> Dict:
    fr_count = sum(1 for s in genuine_scores if s < threshold)
    fa_count = sum(1 for s in impostor_scores if s >= threshold)
    n_gen = len(genuine_scores)
    n_imp = len(impostor_scores)

    frr = fr_count / n_gen if n_gen else 0.0
    far = fa_count / n_imp if n_imp else 0.0

    return {
        "threshold": round(threshold, 4),
        "genuine_count": n_gen,
        "impostor_count": n_imp,
        "false_rejects": fr_count,
        "false_accepts": fa_count,
        "FRR": round(frr, 4),
        "FRR_CI95": wilson_interval(fr_count, n_gen),
        "FAR": round(far, 4),
        "FAR_CI95": wilson_interval(fa_count, n_imp),
    }


def estimate_eer(genuine_scores: List[float], impostor_scores: List[float]) -> Dict:
    best_diff = float("inf")
    best_row = None
    for step in range(0, 1001):
        t = step / 1000.0
        row = compute_metrics_at_threshold(genuine_scores, impostor_scores, t)
        diff = abs(row["FAR"] - row["FRR"])
        if diff < best_diff:
            best_diff = diff
            best_row = row
    eer_val = round((best_row["FAR"] + best_row["FRR"]) / 2.0, 4) if best_row else None
    return {"EER": eer_val, "at_threshold": best_row["threshold"] if best_row else None}


def evaluate_multimodal_and(
    face_gen: List[float],
    voice_gen: List[float],
    face_imp: List[float],
    voice_imp: List[float],
    face_thr: float = 0.50,
    voice_thr: float = 0.40,
) -> Dict:
    n_gen = min(len(face_gen), len(voice_gen))
    n_imp = min(len(face_imp), len(voice_imp))
    gen_accepts = sum(1 for i in range(n_gen) if face_gen[i] >= face_thr and voice_gen[i] >= voice_thr)
    imp_accepts = sum(1 for i in range(n_imp) if face_imp[i] >= face_thr and voice_imp[i] >= voice_thr)
    fr = n_gen - gen_accepts
    return {
        "rule": "STRICT_AND_MODALITY_GATES",
        "face_threshold": face_thr,
        "voice_threshold": voice_thr,
        "genuine_pairs": n_gen,
        "impostor_pairs": n_imp,
        "FRR": round(fr / n_gen, 4) if n_gen else 0.0,
        "FRR_CI95": wilson_interval(fr, n_gen),
        "FAR": round(imp_accepts / n_imp, 4) if n_imp else 0.0,
        "FAR_CI95": wilson_interval(imp_accepts, n_imp),
    }


def run_synthetic_pipeline_sanity() -> Dict:
    """
    Non-empirical pipeline sanity check using explicitly synthetic score vectors.
    Not a real-user accuracy claim.
    """
    t0 = time.perf_counter()
    rng_seed = 42
    import random
    rng = random.Random(rng_seed)

    face_gen = [min(0.99, max(0.0, rng.gauss(0.76, 0.08))) for _ in range(100)]
    face_imp = [min(0.99, max(0.0, rng.gauss(0.22, 0.09))) for _ in range(100)]
    voice_gen = [min(0.99, max(0.0, rng.gauss(0.64, 0.09))) for _ in range(100)]
    voice_imp = [min(0.99, max(0.0, rng.gauss(0.18, 0.08))) for _ in range(100)]

    return {
        "evaluation_type": "SYNTHETIC_PIPELINE_SANITY_ONLY",
        "warning": "Generated from Gaussian toy scores (seed=42) to verify evaluator math only. Do not cite as real-user biometric accuracy.",
        "duration_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        "face_at_0_50": compute_metrics_at_threshold(face_gen, face_imp, 0.50),
        "face_eer": estimate_eer(face_gen, face_imp),
        "voice_at_0_40": compute_metrics_at_threshold(voice_gen, voice_imp, 0.40),
        "voice_eer": estimate_eer(voice_gen, voice_imp),
        "multimodal": evaluate_multimodal_and(face_gen, voice_gen, face_imp, voice_imp, 0.50, 0.40),
    }


def main():
    parser = argparse.ArgumentParser(description="BioShield Biometric Evaluation Protocol Harness")
    parser.add_argument("--manifest", type=Path, help="Path to evaluation split JSON containing genuine/impostor scores per modality")
    parser.add_argument("--synthetic-sanity", action="store_true", help="Run non-empirical synthetic formula sanity check")
    args = parser.parse_args()

    if args.synthetic_sanity:
        print(json.dumps(run_synthetic_pipeline_sanity(), indent=2))
        return

    if not args.manifest or not args.manifest.exists():
        raise SystemExit("Provide a valid --manifest JSON file or pass --synthetic-sanity for math verification.")

    data = json.loads(args.manifest.read_text(encoding="utf-8"))
    if data.get("split") != "EVALUATION":
        raise SystemExit("Refusing to run evaluation on non-EVALUATION split (prevents train/calibration leakage).")

    face = data.get("face", {})
    voice = data.get("voice", {})

    report = {
        "evaluation_type": data.get("dataset_type", "REAL_USER_CONSENTED"),
        "dataset_id": data.get("dataset_id", "unspecified"),
        "split": data.get("split"),
        "face": {
            "at_0_50": compute_metrics_at_threshold(face.get("genuine", []), face.get("impostor", []), 0.50),
            "eer": estimate_eer(face.get("genuine", []), face.get("impostor", [])),
            "quality_rejection_rate": face.get("quality_rejection_rate"),
            "mean_latency_ms": face.get("mean_latency_ms"),
        },
        "voice": {
            "at_0_40": compute_metrics_at_threshold(voice.get("genuine", []), voice.get("impostor", []), 0.40),
            "eer": estimate_eer(voice.get("genuine", []), voice.get("impostor", [])),
            "mean_latency_ms": voice.get("mean_latency_ms"),
            "noise_robustness": voice.get("noise_robustness"),
            "pad_tested": False,
        },
        "multimodal": evaluate_multimodal_and(
            face.get("genuine", []),
            voice.get("genuine", []),
            face.get("impostor", []),
            voice.get("impostor", []),
            0.50,
            0.40,
        ),
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
