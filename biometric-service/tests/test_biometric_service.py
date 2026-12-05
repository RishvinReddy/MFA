import io
import os
import struct
import unittest
from types import SimpleNamespace

os.environ["BIOMETRIC_SKIP_MODEL_LOAD"] = "1"
os.environ["BIOMETRIC_API_KEY"] = "test-internal-key-0123456789abcdef"

import cv2
import numpy as np
from fastapi.testclient import TestClient

import main


def make_jpeg_bytes(width: int = 160, height: int = 160) -> bytes:
    img = np.full((height, width, 3), 128, dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    return buf.tobytes()


def make_wav_bytes(samples: np.ndarray, sample_rate: int = 16000) -> bytes:
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16).tobytes()
    data_len = len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_len,
    )
    return header + pcm


class FakeFaceProcessor:
    is_available = True

    class _Model:
        @staticmethod
        def get(_img):
            emb = np.ones(512, dtype=np.float32) * 0.05
            return [SimpleNamespace(embedding=emb, det_score=0.98, bbox=np.array([20, 20, 120, 120]))]

    _model = _Model()

    @staticmethod
    def get_fast(_img):
        return [
            SimpleNamespace(
                det_score=0.98,
                bbox=np.array([20, 20, 120, 120]),
                kps=np.array([[45, 50], [95, 50], [70, 75], [52, 98], [88, 98]], dtype=np.float32),
            )
        ]

    @staticmethod
    def _estimate_nose_x_ratio(_face):
        return 0.5

    @staticmethod
    def _estimate_head_pose(_face):
        return 0.01

    @staticmethod
    def _estimate_pitch(_face):
        return 0.8

    @staticmethod
    def _estimate_bbox_size(_face, _img):
        return 0.35

    @staticmethod
    def _estimate_blur_score(_img, _face):
        return 42.5


class BiometricServiceTests(unittest.TestCase):
    def setUp(self):
        main.face_processor = None
        main.voice_classifier = None
        main.vad_model = None
        main.whisper_pipe = None
        self.client = TestClient(main.app)
        self.auth_headers = {"x-biometric-api-key": "test-internal-key-0123456789abcdef"}

    def test_liveness_and_readiness_separation(self):
        live = self.client.get("/live")
        self.assertEqual(live.status_code, 200)
        self.assertEqual(live.json()["status"], "alive")

        ready = self.client.get("/ready")
        self.assertEqual(ready.status_code, 503)
        self.assertEqual(ready.json()["status"], "unavailable")

        main.face_processor = FakeFaceProcessor()
        degraded = self.client.get("/health")
        self.assertEqual(degraded.status_code, 503)
        self.assertEqual(degraded.json()["status"], "degraded")

    def test_internal_api_auth_enforced(self):
        res_missing = self.client.post("/extract-face", files={"file": ("a.jpg", make_jpeg_bytes(), "image/jpeg")})
        self.assertEqual(res_missing.status_code, 403)

        res_wrong = self.client.post(
            "/extract-face",
            headers={"x-biometric-api-key": "wrong-key"},
            files={"file": ("a.jpg", make_jpeg_bytes(), "image/jpeg")},
        )
        self.assertEqual(res_wrong.status_code, 403)

    def test_model_not_ready_returns_503(self):
        res = self.client.post(
            "/extract-face",
            headers=self.auth_headers,
            files={"file": ("a.jpg", make_jpeg_bytes(), "image/jpeg")},
        )
        self.assertEqual(res.status_code, 503)
        self.assertEqual(res.json()["error"]["code"], "MODEL_NOT_READY")

    def test_image_validation_and_size_bounds(self):
        main.face_processor = FakeFaceProcessor()

        bad_type = self.client.post(
            "/extract-face",
            headers=self.auth_headers,
            files={"file": ("bad.txt", b"hello world" * 20, "text/plain")},
        )
        self.assertEqual(bad_type.status_code, 415)

        fake_jpg = self.client.post(
            "/extract-face",
            headers=self.auth_headers,
            files={"file": ("fake.jpg", b"NOTAJPEG" * 30, "image/jpeg")},
        )
        self.assertEqual(fake_jpg.status_code, 400)

        orig_max = main.MAX_IMAGE_BYTES
        main.MAX_IMAGE_BYTES = 200
        try:
            oversized = self.client.post(
                "/extract-face",
                headers=self.auth_headers,
                files={"file": ("big.jpg", make_jpeg_bytes(), "image/jpeg")},
            )
            self.assertEqual(oversized.status_code, 413)
        finally:
            main.MAX_IMAGE_BYTES = orig_max

    def test_extract_face_honest_pad_flags(self):
        main.face_processor = FakeFaceProcessor()
        res = self.client.post(
            "/extract-face",
            headers=self.auth_headers,
            files={"file": ("face.jpg", make_jpeg_bytes(), "image/jpeg")},
        )
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["vector_dim"], 512)
        self.assertEqual(body["pad_capability"], "NONE_SINGLE_FRAME")
        self.assertFalse(body["anti_spoof_verified"])

    def test_audio_validation_limits_and_ready_gate(self):
        bad_audio = self.client.post(
            "/extract-voice-embedding",
            headers=self.auth_headers,
            files={"file": ("v.wav", b"12345" * 300, "audio/wav")},
        )
        self.assertEqual(bad_audio.status_code, 503)

        main.voice_classifier = object()
        main.vad_model = SimpleNamespace(eval=lambda: None)
        main.get_speech_timestamps = lambda *_args, **_kwargs: []
        main.collect_chunks = lambda *_args, **_kwargs: None

        corrupt_wav = self.client.post(
            "/extract-voice-embedding",
            headers=self.auth_headers,
            files={"file": ("v.wav", b"NOTAWAVHEADER" * 200, "audio/wav")},
        )
        self.assertEqual(corrupt_wav.status_code, 400)

        short_wav = make_wav_bytes(np.zeros(4000, dtype=np.float32))  # 0.25s
        too_short = self.client.post(
            "/extract-voice-embedding",
            headers=self.auth_headers,
            files={"file": ("v.wav", short_wav, "audio/wav")},
        )
        self.assertEqual(too_short.status_code, 400)

        clipped_wav = make_wav_bytes(np.ones(24000, dtype=np.float32))  # 1.5s full-scale square clip
        clipped_res = self.client.post(
            "/extract-voice-embedding",
            headers=self.auth_headers,
            files={"file": ("v.wav", clipped_wav, "audio/wav")},
        )
        self.assertEqual(clipped_res.status_code, 400)
        self.assertIn("VOICE_CLIPPED", clipped_res.json()["detail"])


if __name__ == "__main__":
    unittest.main()
