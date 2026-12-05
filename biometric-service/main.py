from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import string
import tempfile
import threading
import time
from contextlib import asynccontextmanager
from typing import List, Optional

os.environ.setdefault("NO_ALBUMENTATIONS_UPDATE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import anyio
import cv2
import numpy as np
import uvicorn
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from face_processor import FaceProcessor

# ── Structured, Secret-Free JSON Logging ─────────────────────────────────────

class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(record.created)),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if hasattr(record, "extra_fields") and isinstance(record.extra_fields, dict):
            payload.update(record.extra_fields)
        return json.dumps(payload, default=str)


handler = logging.StreamHandler()
handler.setFormatter(JsonFormatter())
logger = logging.getLogger("bioshield.biometric")
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())
logger.handlers = [handler]
logger.propagate = False


def log_event(level: int, event: str, **fields) -> None:
    logger.log(level, event, extra={"extra_fields": {"event": event, **fields}})


# ── Limits & Validation Constants ────────────────────────────────────────────

MAX_IMAGE_BYTES = int(os.environ.get("MAX_IMAGE_BYTES", str(10 * 1024 * 1024)))  # 10 MB
MIN_IMAGE_BYTES = 100
MAX_SEQUENCE_FRAMES = 30
MAX_SEQUENCE_TOTAL_BYTES = 30 * 1024 * 1024
MAX_AUDIO_BYTES = int(os.environ.get("MAX_AUDIO_BYTES", str(15 * 1024 * 1024)))  # 15 MB
MIN_AUDIO_BYTES = 1000
MIN_AUDIO_DURATION_SEC = 1.0
MAX_AUDIO_DURATION_SEC = 20.0
MIN_SPEECH_DURATION_SEC = 0.8
MIN_SPEECH_RMS = 0.005
MAX_CLIP_RATIO = 0.15
MIN_SPEECH_RATIO = 0.15

ALLOWED_IMAGE_CONTENT_TYPES = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/bmp",
    "application/octet-stream",
    "",
}

ALLOWED_AUDIO_CONTENT_TYPES = {
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/webm",
    "audio/ogg",
    "audio/mpeg",
    "audio/mp3",
    "audio/flac",
    "application/octet-stream",
    "",
}

# ── Runtime Model State ──────────────────────────────────────────────────────

face_processor: Optional[FaceProcessor] = None
whisper_pipe = None
voice_classifier = None
vad_model = None
vad_utils = None
get_speech_timestamps = None
collect_chunks = None
model_load_errors: dict[str, str] = {}
models_initialized: bool = False

inference_thread_lock = threading.Lock()
analysis_lock = asyncio.Lock()


def load_models() -> None:
    """Loads biometric models deterministically with fail-closed state tracking."""
    global face_processor, whisper_pipe, voice_classifier, vad_model, vad_utils
    global get_speech_timestamps, collect_chunks, models_initialized

    if os.environ.get("BIOMETRIC_SKIP_MODEL_LOAD") == "1":
        log_event(logging.INFO, "model_load_skipped", reason="BIOMETRIC_SKIP_MODEL_LOAD=1")
        models_initialized = True
        return

    # 1. InsightFace (Face detection + ArcFace 512-D embeddings)
    try:
        fp = FaceProcessor()
        if not fp.is_available:
            raise RuntimeError("FaceProcessor initialization returned unavailable")
        face_processor = fp
        log_event(logging.INFO, "model_loaded", model="insightface_buffalo_l")
    except Exception as exc:
        face_processor = None
        model_load_errors["face"] = type(exc).__name__
        log_event(logging.ERROR, "model_load_failed", model="insightface_buffalo_l", error_type=type(exc).__name__)

    # 2. Whisper ASR (speech phrase transcription)
    try:
        from transformers import pipeline

        whisper_pipe = pipeline("automatic-speech-recognition", model="openai/whisper-tiny")
        log_event(logging.INFO, "model_loaded", model="openai/whisper-tiny")
    except Exception as exc:
        whisper_pipe = None
        model_load_errors["asr"] = type(exc).__name__
        log_event(logging.WARNING, "model_load_failed", model="openai/whisper-tiny", error_type=type(exc).__name__)

    # 3. SpeechBrain ECAPA-TDNN (Speaker verification embeddings)
    try:
        import speechbrain.utils.importutils
        from speechbrain.inference.speaker import EncoderClassifier

        _orig_getattr = speechbrain.utils.importutils.LazyModule.__getattr__

        def _safe_getattr(self, attr):
            if attr == "__file__":
                raise AttributeError(f"LazyModule has no attribute {attr}")
            return _orig_getattr(self, attr)

        speechbrain.utils.importutils.LazyModule.__getattr__ = _safe_getattr
        voice_classifier = EncoderClassifier.from_hparams(
            source="speechbrain/spkrec-ecapa-voxceleb",
            run_opts={"device": "cpu"},
        )
        log_event(logging.INFO, "model_loaded", model="speechbrain/spkrec-ecapa-voxceleb")
    except Exception as exc:
        voice_classifier = None
        model_load_errors["voice"] = type(exc).__name__
        log_event(logging.ERROR, "model_load_failed", model="speechbrain/spkrec-ecapa-voxceleb", error_type=type(exc).__name__)

    # 4. Silero VAD (Speech activity detection)
    try:
        import torch

        vad_model, vad_utils = torch.hub.load(
            repo_or_dir="snakers4/silero-vad",
            model="silero_vad",
            force_reload=False,
            trust_repo=True,
        )
        (get_speech_timestamps, _save_audio, _read_audio, _vad_iter, collect_chunks) = vad_utils
        log_event(logging.INFO, "model_loaded", model="silero_vad")
    except Exception as exc:
        vad_model = None
        vad_utils = None
        get_speech_timestamps = None
        collect_chunks = None
        model_load_errors["vad"] = type(exc).__name__
        log_event(logging.ERROR, "model_load_failed", model="silero_vad", error_type=type(exc).__name__)

    models_initialized = True


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_models()
    yield


# ── Helper Functions ──────────────────────────────────────────────────────────

def normalize_text(text: str) -> str:
    text = text.lower()
    text = text.translate(str.maketrans("", "", string.punctuation))
    return re.sub(r"\s+", " ", text).strip()


def has_valid_image_magic(contents: bytes) -> bool:
    if contents.startswith(b"\xff\xd8\xff"):
        return True  # JPEG
    if contents.startswith(b"\x89PNG\r\n\x1a\n"):
        return True  # PNG
    if len(contents) >= 12 and contents[:4] == b"RIFF" and contents[8:12] == b"WEBP":
        return True  # WEBP
    if contents.startswith(b"BM"):
        return True  # BMP
    return False


def has_valid_audio_magic(contents: bytes) -> bool:
    if len(contents) >= 12 and contents[:4] == b"RIFF" and contents[8:12] == b"WAVE":
        return True  # WAV
    if contents.startswith(b"OggS") or contents.startswith(b"fLaC") or contents.startswith(b"ID3"):
        return True  # OGG, FLAC, MP3-ID3
    if len(contents) >= 4 and contents[:4] == b"\x1a\x45\xdf\xa3":
        return True  # WebM / Matroska
    if len(contents) >= 2 and contents[0] == 0xFF and (contents[1] & 0xE0) == 0xE0:
        return True  # Raw MP3 frame sync
    return False


def validate_image_upload(contents: bytes, content_type: Optional[str]) -> np.ndarray:
    ct = (content_type or "").split(";")[0].strip().lower()
    if ct not in ALLOWED_IMAGE_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="Unsupported image media type.")
    if len(contents) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image upload exceeds maximum allowed size.")
    if len(contents) < MIN_IMAGE_BYTES or not has_valid_image_magic(contents):
        raise HTTPException(status_code=400, detail="Invalid or corrupt image payload.")

    nparr = np.frombuffer(contents, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        raise HTTPException(status_code=400, detail="Unable to decode image.")
    return img


def validate_audio_upload(contents: bytes, content_type: Optional[str]) -> None:
    ct = (content_type or "").split(";")[0].strip().lower()
    if ct not in ALLOWED_AUDIO_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="Unsupported audio media type.")
    if len(contents) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio upload exceeds maximum allowed size.")
    if len(contents) < MIN_AUDIO_BYTES or not has_valid_audio_magic(contents):
        raise HTTPException(status_code=400, detail="Invalid or corrupt audio payload.")


def extract_ecapa_embedding(signal_np: np.ndarray, fs: int = 16000) -> np.ndarray:
    import torch
    import torchaudio

    if voice_classifier is None:
        raise RuntimeError("Voice classifier is not available.")

    signal = torch.tensor(signal_np, dtype=torch.float32)
    if len(signal.shape) == 1:
        signal = signal.unsqueeze(0)

    if fs != 16000:
        resampler = torchaudio.transforms.Resample(fs, 16000)
        signal = resampler(signal)

    with torch.no_grad():
        embeddings = voice_classifier.encode_batch(signal)
        emb = embeddings.squeeze()
        if emb.dim() == 0:
            emb = emb.unsqueeze(0)
        emb_norm = torch.nn.functional.normalize(emb, p=2, dim=0)

    return emb_norm.numpy()


# ── FastAPI Application & Auth ───────────────────────────────────────────────

app = FastAPI(title="BioShield Biometric Engine", version="1.3.0", lifespan=lifespan)

ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("ALLOWED_ORIGINS", "http://localhost:8080,http://127.0.0.1:8080").split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["x-biometric-api-key", "x-request-id", "content-type"],
)


def get_configured_api_key() -> Optional[str]:
    return os.environ.get("BIOMETRIC_API_KEY")


def verify_api_key(x_biometric_api_key: Optional[str] = Header(None)) -> str:
    configured = get_configured_api_key()
    if not configured:
        raise HTTPException(status_code=503, detail="Biometric service API key is not configured.")
    if not x_biometric_api_key or not secrets.compare_digest(x_biometric_api_key, configured):
        raise HTTPException(status_code=403, detail="Forbidden: Invalid Biometric API Key.")
    return x_biometric_api_key


def build_readiness_payload() -> tuple[int, dict]:
    face_ready = bool(face_processor and face_processor.is_available)
    voice_ready = voice_classifier is not None
    vad_ready = vad_model is not None and get_speech_timestamps is not None and collect_chunks is not None
    asr_ready = whisper_pipe is not None
    api_auth_configured = bool(get_configured_api_key())
    overall_ready = face_ready and voice_ready and vad_ready and api_auth_configured

    status_label = "ready" if overall_ready else ("degraded" if (face_ready or voice_ready) else "unavailable")
    http_code = 200 if overall_ready else 503

    return http_code, {
        "status": status_label,
        "service": "bioshield-biometric-engine",
        "faceDetector": "ready" if face_ready else "unavailable",
        "faceEmbeddingModel": "ready" if face_ready else "unavailable",
        "voiceModel": "ready" if voice_ready else "unavailable",
        "speechRecognition": "ready" if asr_ready else "unavailable",
        "voiceActivityDetection": "ready" if vad_ready else "unavailable",
        "internalApiAuth": "configured" if api_auth_configured else "missing",
        "padCapability": "HEURISTIC_MOTION_VARIANCE_ONLY",
    }


@app.get("/")
def root_info():
    return {
        "service": "bioshield-biometric-engine",
        "version": "1.3.0",
        "liveness": "/live",
        "readiness": "/ready",
    }


@app.get("/live")
def liveness_probe():
    return {"status": "alive", "service": "bioshield-biometric-engine"}


@app.get("/ready")
def readiness_probe():
    code, payload = build_readiness_payload()
    return JSONResponse(status_code=code, content=payload)


@app.get("/health")
def health_check_endpoint():
    code, payload = build_readiness_payload()
    return JSONResponse(status_code=code, content=payload)


# ── Face Endpoints ────────────────────────────────────────────────────────────

@app.post("/extract-face", dependencies=[Depends(verify_api_key)])
async def extract_face(request: Request, file: UploadFile = File(...)):
    req_id = request.headers.get("x-request-id", "UNKNOWN")
    if face_processor is None or not face_processor.is_available:
        return JSONResponse(
            status_code=503,
            content={"error": {"code": "MODEL_NOT_READY", "message": "Face recognition model is not ready."}},
        )

    t0 = time.perf_counter()
    try:
        contents = await file.read()
        img = validate_image_upload(contents, file.content_type)

        async with analysis_lock:
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            mean_brightness = float(np.mean(gray))
            rms_contrast = float(np.std(gray))

            def do_inference(image):
                return face_processor._model.get(image)

            faces = await anyio.to_thread.run_sync(do_inference, img)
            if len(faces) == 0:
                return JSONResponse(status_code=422, content={"error": {"code": "NO_FACE_DETECTED", "message": "No usable face was detected."}})
            if len(faces) > 1:
                return JSONResponse(status_code=422, content={"error": {"code": "MULTIPLE_FACES", "message": "Multiple faces detected."}})

            face = faces[0]
            embedding = face.embedding.astype(np.float32)

        nose_x_ratio = face_processor._estimate_nose_x_ratio(face)
        yaw = face_processor._estimate_head_pose(face)
        bbox_size = face_processor._estimate_bbox_size(face, img)
        blur_score = face_processor._estimate_blur_score(img, face)

        det_score = float(getattr(face, "det_score", 0.0))
        bbox_dict = None
        center_x, center_y = 0.5, 0.5
        if hasattr(face, "bbox") and face.bbox is not None and len(face.bbox) == 4 and img.shape[1] > 0 and img.shape[0] > 0:
            x1, y1, x2, y2 = face.bbox
            center_x = float((x1 + x2) / 2.0) / float(img.shape[1])
            center_y = float((y1 + y2) / 2.0) / float(img.shape[0])
            bbox_dict = {"x": int(x1), "y": int(y1), "width": int(x2 - x1), "height": int(y2 - y1)}

        if blur_score is not None and blur_score < 8.0:
            return JSONResponse(
                status_code=422,
                content={
                    "error": {
                        "code": "FACE_QUALITY_INSUFFICIENT",
                        "message": f"Image is too blurry (sharpness: {blur_score:.1f}, minimum: 8.0).",
                    }
                },
            )

        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        log_event(logging.INFO, "extract_face_ok", request_id=req_id, latency_ms=latency_ms, blur_score=round(float(blur_score or 0.0), 2))

        return {
            "success": True,
            "status": "success",
            "modality": "face",
            "vector_dim": 512,
            "faceCount": 1,
            "face_count": 1,
            "embedding": embedding.tolist(),
            "engine": "InsightFace",
            "model": {
                "name": "buffalo_l",
                "version": "1.2.0",
                "dimensions": 512,
            },
            "pad_capability": "NONE_SINGLE_FRAME",
            "anti_spoof_verified": False,
            "quality": {
                "score": round(float(blur_score), 2) if blur_score is not None else 0.0,
                "acceptable": True,
            },
            "quality_metrics": {
                "blur_score": round(float(blur_score), 2) if blur_score is not None else 0.0,
                "bbox_size": round(float(bbox_size), 4) if bbox_size is not None else 0.0,
                "yaw": round(float(yaw), 4) if yaw is not None else 0.0,
                "nose_x_ratio": round(float(nose_x_ratio), 4) if nose_x_ratio is not None else 0.5,
                "brightness": round(mean_brightness, 2),
                "contrast": round(rms_contrast, 2),
                "center_x": round(center_x, 4),
                "center_y": round(center_y, 4),
                "confidence": round(det_score, 4),
                "bounding_box": bbox_dict,
            },
        }
    except HTTPException:
        raise
    except Exception as exc:
        log_event(logging.ERROR, "extract_face_failed", request_id=req_id, error_type=type(exc).__name__)
        return JSONResponse(status_code=500, content={"error": {"code": "EMBEDDING_MODEL_FAILURE", "message": "Face embedding inference failed."}})


@app.post("/analyze-frame", dependencies=[Depends(verify_api_key)])
async def analyze_frame(request: Request, file: UploadFile = File(...)):
    req_id = request.headers.get("x-request-id", "UNKNOWN")
    if face_processor is None or not face_processor.is_available:
        return JSONResponse(
            status_code=503,
            content={"status": "error", "error": {"code": "MODEL_NOT_READY", "message": "Face detector is not ready."}, "face_count": 0, "quality_metrics": {}},
        )

    t0 = time.perf_counter()
    try:
        contents = await file.read()
        img = validate_image_upload(contents, file.content_type)

        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        mean_brightness = float(np.mean(gray))
        rms_contrast = float(np.std(gray))

        def do_inference(image):
            if not inference_thread_lock.acquire(blocking=False):
                return None, True
            try:
                return face_processor.get_fast(image), False
            finally:
                inference_thread_lock.release()

        faces, busy = await anyio.to_thread.run_sync(do_inference, img)
        if busy or faces is None:
            return {"status": "error", "message": "ENGINE_BUSY", "face_count": 0, "quality_metrics": {}}

        face_count = len(faces)
        if face_count != 1:
            global_blur_score = float(cv2.Laplacian(gray, cv2.CV_64F).var())
            return {
                "status": "success",
                "face_count": face_count,
                "embedding": None,
                "quality_metrics": {
                    "blur_score": round(global_blur_score, 2),
                    "bbox_size": 0.0,
                    "yaw": 0.0,
                    "nose_x_ratio": 0.5,
                    "brightness": round(mean_brightness, 2),
                    "contrast": round(rms_contrast, 2),
                    "center_x": 0.5,
                    "center_y": 0.5,
                    "confidence": 0.0,
                    "bounding_box": None,
                },
            }

        face = faces[0]
        nose_x_ratio = face_processor._estimate_nose_x_ratio(face)
        yaw = face_processor._estimate_head_pose(face)
        bbox_size = face_processor._estimate_bbox_size(face, img)
        blur_score = face_processor._estimate_blur_score(img, face)

        det_score = float(getattr(face, "det_score", 0.0))
        bbox_dict = None
        center_x, center_y = 0.5, 0.5
        if hasattr(face, "bbox") and face.bbox is not None and len(face.bbox) == 4 and img.shape[1] > 0 and img.shape[0] > 0:
            x1, y1, x2, y2 = face.bbox
            center_x = float((x1 + x2) / 2.0) / float(img.shape[1])
            center_y = float((y1 + y2) / 2.0) / float(img.shape[0])
            bbox_dict = {"x": int(x1), "y": int(y1), "width": int(x2 - x1), "height": int(y2 - y1)}

        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        log_event(logging.DEBUG, "analyze_frame_ok", request_id=req_id, latency_ms=latency_ms)

        return {
            "status": "success",
            "modality": "face",
            "vector_dim": 512,
            "face_count": 1,
            "embedding": None,
            "engine": "InsightFace",
            "quality_metrics": {
                "blur_score": round(float(blur_score), 2) if blur_score is not None else 0.0,
                "bbox_size": round(float(bbox_size), 4) if bbox_size is not None else 0.0,
                "yaw": round(float(yaw), 4) if yaw is not None else 0.0,
                "nose_x_ratio": round(float(nose_x_ratio), 4) if nose_x_ratio is not None else 0.5,
                "brightness": round(mean_brightness, 2),
                "contrast": round(rms_contrast, 2),
                "center_x": round(center_x, 4),
                "center_y": round(center_y, 4),
                "confidence": round(det_score, 4),
                "bounding_box": bbox_dict,
            },
        }
    except HTTPException:
        raise
    except Exception as exc:
        log_event(logging.ERROR, "analyze_frame_failed", request_id=req_id, error_type=type(exc).__name__)
        return JSONResponse(status_code=500, content={"error": {"code": "FRAME_ANALYSIS_FAILED", "message": "Frame analysis failed."}})


@app.post("/analyze-sequence", dependencies=[Depends(verify_api_key)])
async def analyze_sequence(request: Request, files: List[UploadFile] = File(...), expected_sequence: str = Form(...)):
    req_id = request.headers.get("x-request-id", "UNKNOWN")
    if face_processor is None or not face_processor.is_available:
        return JSONResponse(
            status_code=503,
            content={"error": {"code": "MODEL_NOT_READY", "message": "Face recognition model is not ready."}},
        )

    if len(files) == 0 or len(files) > MAX_SEQUENCE_FRAMES:
        raise HTTPException(status_code=400, detail=f"Sequence must contain between 1 and {MAX_SEQUENCE_FRAMES} frames.")

    t0_start = time.perf_counter()
    try:
        try:
            sequence_actions = json.loads(expected_sequence)
            if not isinstance(sequence_actions, list):
                raise ValueError("expected_sequence must be a JSON array")
        except Exception:
            raise HTTPException(status_code=400, detail="Malformed expected_sequence parameter.")

        total_bytes = 0
        decoded_frames: list[np.ndarray] = []
        for upload in files:
            contents = await upload.read()
            total_bytes += len(contents)
            if total_bytes > MAX_SEQUENCE_TOTAL_BYTES:
                raise HTTPException(status_code=413, detail="Sequence upload exceeds maximum allowed size.")
            try:
                img = validate_image_upload(contents, upload.content_type)
                decoded_frames.append(img)
            except HTTPException as http_err:
                if http_err.status_code == 413:
                    raise
                continue

        async with analysis_lock:
            valid_frames: list[np.ndarray] = []
            yaws: list[float] = []
            brightness_list: list[float] = []
            bboxes: list = []

            for img in decoded_frames:
                gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

                def do_seq_inference(image):
                    with inference_thread_lock:
                        return face_processor.get_fast(image)

                faces = await anyio.to_thread.run_sync(do_seq_inference, img)
                if len(faces) != 1:
                    continue

                face = faces[0]
                if float(getattr(face, "det_score", 0.0)) < 0.50:
                    continue

                yaw = face_processor._estimate_head_pose(face)
                if yaw is not None:
                    yaws.append(yaw)

                brightness_list.append(float(np.mean(gray)))
                if hasattr(face, "bbox") and face.bbox is not None and len(face.bbox) == 4:
                    bboxes.append(face.bbox)
                valid_frames.append(img)

            if len(valid_frames) < 3:
                return {
                    "success": False,
                    "liveness": 0.0,
                    "spoof_detected": False,
                    "pad_capability": "HEURISTIC_MOTION_VARIANCE_ONLY",
                    "error": "INSUFFICIENT_DATA",
                }

            bbox_var = float(np.var([b[0] for b in bboxes])) if bboxes else 0.0
            brightness_var = float(np.var(brightness_list)) if brightness_list else 0.0
            static_spoof = bbox_var < 0.1 and brightness_var < 0.1

            challenge_score = 1.0
            state_machine = []
            if sequence_actions:
                for action in sequence_actions:
                    if action in ["TURN_LEFT", "TURN_RIGHT"]:
                        state_machine.append(action)
                        state_machine.append("RETURN_NEUTRAL")
                    else:
                        state_machine.append(action)

                if state_machine and state_machine[-1] == "RETURN_NEUTRAL":
                    state_machine.pop()

                current_state_idx = 0
                TURN_THRESHOLD = 0.15
                NEUTRAL_TOLERANCE = 0.08
                neutral_frames = yaws[: min(3, len(yaws))]
                neutral_yaw = float(np.median(neutral_frames)) if neutral_frames else 0.0
                state_transitions = []

                for frame_idx, yaw in enumerate(yaws):
                    if current_state_idx >= len(state_machine):
                        break
                    target = state_machine[current_state_idx]
                    delta_yaw = yaw - neutral_yaw
                    state_advanced = False

                    if target == "TURN_LEFT" and delta_yaw >= TURN_THRESHOLD:
                        state_advanced = True
                    elif target == "TURN_RIGHT" and delta_yaw <= -TURN_THRESHOLD:
                        state_advanced = True
                    elif target == "RETURN_NEUTRAL" and abs(delta_yaw) <= NEUTRAL_TOLERANCE:
                        state_advanced = True
                    elif target not in ("TURN_LEFT", "TURN_RIGHT", "RETURN_NEUTRAL"):
                        state_advanced = True

                    if state_advanced:
                        state_transitions.append({"state": target, "frame": frame_idx, "deltaYaw": delta_yaw})
                        current_state_idx += 1

                if current_state_idx < len(state_machine):
                    failed_state = state_machine[current_state_idx]
                    return {
                        "success": False,
                        "liveness": 0.2,
                        "spoof_detected": False,
                        "pad_capability": "HEURISTIC_MOTION_VARIANCE_ONLY",
                        "error": "LIVENESS_SEQUENCE_INCOMPLETE",
                        "diagnostics": {
                            "failedState": failed_state,
                            "neutralYaw": neutral_yaw,
                            "requiredDeltaYaw": TURN_THRESHOLD,
                            "stateTransitions": state_transitions,
                        },
                    }

            liveness = 0.1 if static_spoof else min(1.0, max(0.0, 0.5 + (0.5 * challenge_score)))
            spoof_detected = liveness < 0.3 or static_spoof

            # Select best neutral frame for identity comparison
            best_img = valid_frames[0]
            if len(yaws) == len(valid_frames):
                best_idx = int(np.argmin([abs(y) for y in yaws]))
                best_img = valid_frames[best_idx]

            def extract_best_emb(img):
                with inference_thread_lock:
                    return face_processor._model.get(img)

            full_faces = await anyio.to_thread.run_sync(extract_best_emb, best_img)
            if len(full_faces) != 1:
                return {
                    "success": False,
                    "liveness": round(float(liveness), 4),
                    "spoof_detected": bool(spoof_detected),
                    "pad_capability": "HEURISTIC_MOTION_VARIANCE_ONLY",
                    "error": "FACE_EXTRACTION_FAILED",
                }

            best_emb = full_faces[0].embedding.astype(np.float32).tolist()
            latency_ms = round((time.perf_counter() - t0_start) * 1000.0, 2)
            log_event(logging.INFO, "analyze_sequence_ok", request_id=req_id, frame_count=len(files), latency_ms=latency_ms)

            return {
                "success": True,
                "liveness": round(float(liveness), 4),
                "spoof_detected": bool(spoof_detected),
                "pad_capability": "HEURISTIC_MOTION_VARIANCE_ONLY",
                "anti_spoof_verified": False,
                "embedding": best_emb,
                "metrics": {
                    "challenge_score": float(challenge_score),
                    "bbox_variance": bbox_var,
                    "brightness_variance": brightness_var,
                    "frames_processed": len(valid_frames),
                },
            }
    except HTTPException:
        raise
    except Exception as exc:
        log_event(logging.ERROR, "analyze_sequence_failed", request_id=req_id, error_type=type(exc).__name__)
        return JSONResponse(status_code=500, content={"error": {"code": "SEQUENCE_ANALYSIS_FAILED", "message": "Face sequence analysis failed."}})


# ── Voice Endpoints ────────────────────────────────────────────────────────────

@app.post("/extract-voice-embedding", dependencies=[Depends(verify_api_key)])
async def extract_voice_embedding(request: Request, file: UploadFile = File(...)):
    req_id = request.headers.get("x-request-id", "UNKNOWN")
    if voice_classifier is None or vad_model is None or get_speech_timestamps is None or collect_chunks is None:
        return JSONResponse(
            status_code=503,
            content={"error": {"code": "MODEL_NOT_READY", "message": "Voice biometric models are not ready."}},
        )

    tmp_path = None
    t0 = time.perf_counter()
    try:
        contents = await file.read()
        validate_audio_upload(contents, file.content_type)

        with tempfile.NamedTemporaryFile(delete=False, suffix=".wav") as tmp:
            tmp.write(contents)
            tmp_path = tmp.name

        import soundfile as sf
        import torch
        import torchaudio

        speech, sr = sf.read(tmp_path)
        if len(speech.shape) > 1:
            speech = np.mean(speech, axis=1)

        if sr != 16000:
            resampler = torchaudio.transforms.Resample(orig_freq=sr, new_freq=16000)
            speech = resampler(torch.tensor(speech, dtype=torch.float32)).numpy()
            sr = 16000

        speech = np.array(speech, dtype=np.float32)
        total_duration = float(len(speech)) / float(sr)

        if total_duration < MIN_AUDIO_DURATION_SEC:
            raise HTTPException(status_code=400, detail="VOICE_TOO_SHORT: Audio duration below minimum threshold.")
        if total_duration > MAX_AUDIO_DURATION_SEC:
            raise HTTPException(status_code=400, detail="VOICE_TOO_LONG: Audio duration exceeds maximum threshold.")

        clip_ratio = float(np.mean(np.abs(speech) >= 0.99)) if len(speech) > 0 else 0.0
        if clip_ratio > MAX_CLIP_RATIO:
            raise HTTPException(status_code=400, detail="VOICE_CLIPPED: Audio signal severely clipped.")

        speech_tensor = torch.tensor(speech, dtype=torch.float32)
        vad_model.eval()
        speech_timestamps = get_speech_timestamps(speech_tensor, vad_model, sampling_rate=16000, speech_pad_ms=150)

        if not speech_timestamps:
            raise HTTPException(status_code=400, detail="VOICE_SILENT: No speech detected in audio.")

        trimmed_speech_tensor = collect_chunks(speech_timestamps, speech_tensor)
        trimmed_speech = trimmed_speech_tensor.numpy()
        speech_duration = float(len(trimmed_speech)) / 16000.0
        speech_ratio = speech_duration / total_duration if total_duration > 0 else 0.0
        speech_rms = float(np.sqrt(np.mean(np.square(trimmed_speech)))) if len(trimmed_speech) > 0 else 0.0

        if speech_duration < MIN_SPEECH_DURATION_SEC:
            raise HTTPException(status_code=400, detail=f"VOICE_TOO_SHORT: Speech duration ({speech_duration:.2f}s) insufficient.")
        if speech_ratio < MIN_SPEECH_RATIO:
            raise HTTPException(status_code=400, detail="VOICE_LOW_SPEECH_RATIO: Too much non-speech noise or silence.")
        if speech_rms < MIN_SPEECH_RMS:
            raise HTTPException(status_code=400, detail="VOICE_SILENT: Audio volume too low for reliable extraction.")

        raw_text = ""
        normalized_text = ""
        if whisper_pipe is not None:
            try:
                transcription = whisper_pipe(
                    {"raw": speech, "sampling_rate": sr},
                    generate_kwargs={"language": "en"},
                    return_timestamps=False,
                )
                raw_text = transcription.get("text", "")
                normalized_text = normalize_text(raw_text)
            except Exception as w_exc:
                log_event(logging.WARNING, "whisper_transcription_failed", request_id=req_id, error_type=type(w_exc).__name__)

        embedding = extract_ecapa_embedding(signal_np=trimmed_speech, fs=16000)

        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        log_event(
            logging.INFO,
            "extract_voice_ok",
            request_id=req_id,
            latency_ms=latency_ms,
            speech_duration=round(speech_duration, 2),
        )

        return {
            "success": True,
            "status": "success",
            "modality": "voice",
            "vector_dim": 192,
            "embedding": embedding.tolist(),
            "raw_text": raw_text,
            "normalized_text": normalized_text,
            "engine": "SpeechBrain",
            "model": {
                "name": "spkrec-ecapa-voxceleb",
                "dimensions": 192,
            },
            "pad_capability": "PHRASE_CHALLENGE_ONLY",
            "anti_spoof_verified": False,
            "quality": {
                "score": round(min(100.0, speech_ratio * 100.0), 2),
                "rms": round(speech_rms, 4),
                "clip_ratio": round(clip_ratio, 4),
            },
            "metrics": {
                "length_bytes": len(contents),
                "total_duration": total_duration,
                "speech_duration": speech_duration,
                "speech_ratio": speech_ratio,
                "vad_segments": len(speech_timestamps),
            },
        }
    except HTTPException:
        raise
    except Exception as exc:
        log_event(logging.ERROR, "extract_voice_failed", request_id=req_id, error_type=type(exc).__name__)
        return JSONResponse(status_code=500, content={"error": {"code": "VOICE_EXTRACTION_FAILED", "message": "Voice extraction failed."}})
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except Exception:
                pass


if __name__ == "__main__":
    uvicorn.run("main:app", host="127.0.0.1", port=5000, reload=False)
