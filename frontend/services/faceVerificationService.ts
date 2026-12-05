export interface FaceVerificationResult {
    status: "PASSED" | "FAILED" | "ERROR" | "UNAVAILABLE" | "INSUFFICIENT_DATA" | "TIMEOUT";
    checks: {
        cameraReady: boolean;
        faceDetected: boolean;
        singleFace: boolean;
        qualityPassed: boolean;
        livenessPassed: boolean;
        matchPassed: boolean;
        failureReason?: string;
    };
    similarityScore?: number;
    qualityMetrics?: {
        blurScore: number;
        bboxSize: number;
        yaw: number;
        faceCount: number;
        noseXRatio?: number;
        brightness?: number;
        contrast?: number;
        centerX?: number;
        centerY?: number;
        confidence?: number;
        boundingBox?: { x: number; y: number; width: number; height: number; } | null;
    };
    modelVersion: string;
    evidenceId: string;
    verifiedAt: number;
}

export interface EnrollmentCeremonyResult {
    success: boolean;
    samplesProcessed: number;
    referenceId?: string;
    qualityScore?: number;
    error?: string;
}

const BACKEND_BASE_URL = (import.meta as any).env?.VITE_API_BASE_URL || 'http://localhost:8080';
const MODEL_VERSION = 'InsightFace_buffalo_l_v1.1';

function buildAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    const token = sessionStorage.getItem('accessToken');
    const sessionId = sessionStorage.getItem('sessionId');
    const enrollmentToken = sessionStorage.getItem('enrollmentToken');
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    } else if (sessionId) {
        headers['x-session-id'] = sessionId;
    } else if (enrollmentToken) {
        headers['x-enrollment-token'] = enrollmentToken;
    }
    return headers;
}

export const faceVerificationService = {
    /**
     * Checks biometric service readiness via the trusted Node backend proxy.
     */
    async getBackendStatus(): Promise<boolean> {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(new Error('Health check timed out after 3s')), 3000);
            const res = await fetch(`${BACKEND_BASE_URL}/api/biometric/health`, { method: 'GET', signal: controller.signal });
            clearTimeout(timeoutId);
            if (res.ok) {
                const data = await res.json();
                return data.status === 'ready' || data.status === 'active';
            }
            return false;
        } catch {
            return false;
        }
    },

    /**
     * Authoritative health check endpoint via Node backend proxy.
     */
    async assertBiometricEngineReady(): Promise<{ status: string; service: string; faceDetector: string; faceEmbeddingModel: string }> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(new Error('Biometric engine readiness check timed out after 3.5s')), 3500);
        try {
            const response = await fetch(`${BACKEND_BASE_URL}/api/biometric/health`, {
                method: 'GET',
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!response.ok) {
                throw new Error(`[BIOMETRIC_ENGINE_ERROR] Biometric engine unhealthy (HTTP ${response.status}).`);
            }
            const health = await response.json();
            if (health.faceDetector !== 'ready' || health.faceEmbeddingModel !== 'ready' || (health.status !== 'ready' && health.status !== 'degraded')) {
                throw new Error('[BIOMETRIC_ENGINE_ERROR] Biometric engine AI models are not ready.');
            }
            return health;
        } catch (e: any) {
            clearTimeout(timeoutId);
            if (e?.message?.includes('[BIOMETRIC_')) {
                throw e;
            }
            throw new Error('[BIOMETRIC_ENGINE_UNAVAILABLE] The biometric service could not be reached via the backend.');
        }
    },

    async analyzeFrame(imageBlob: Blob): Promise<{
        status: string;
        faceCount: number;
        qualityMetrics: {
            blurScore: number;
            bboxSize: number;
            yaw: number;
            noseXRatio: number;
            brightness: number;
            contrast: number;
            centerX: number;
            centerY: number;
            confidence: number;
            boundingBox: { x: number; y: number; width: number; height: number; } | null;
        };
    }> {
        const formData = new FormData();
        formData.append('file', imageBlob, 'frame.jpg');

        const requestId = `FACE-FRAME-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const startTime = Date.now();

        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
            controller.abort(new Error(`Face analysis request timed out after 8s (ID: ${requestId})`));
        }, 8000);

        try {
            const res = await fetch(`${BACKEND_BASE_URL}/api/biometric/analyze-frame`, {
                method: 'POST',
                headers: buildAuthHeaders({ 'x-request-id': requestId }),
                body: formData,
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (res.ok) {
                const data = await res.json();
                if (data?.message === 'ENGINE_BUSY') {
                    return { status: 'error' as const, faceCount: 0, qualityMetrics: { blurScore: 0, bboxSize: 0, yaw: 0, noseXRatio: 0.5, brightness: 0, contrast: 0, centerX: 0.5, centerY: 0.5, confidence: 0, boundingBox: null } };
                }
                return {
                    status: data.status || 'success',
                    faceCount: data.face_count || 0,
                    qualityMetrics: {
                        blurScore: data.quality_metrics?.blur_score || 0,
                        bboxSize: data.quality_metrics?.bbox_size || 0,
                        yaw: data.quality_metrics?.yaw || 0,
                        noseXRatio: data.quality_metrics?.nose_x_ratio ?? 0.5,
                        brightness: data.quality_metrics?.brightness || 0,
                        contrast: data.quality_metrics?.contrast || 0,
                        centerX: data.quality_metrics?.center_x ?? 0.5,
                        centerY: data.quality_metrics?.center_y ?? 0.5,
                        confidence: data.quality_metrics?.confidence || 0,
                        boundingBox: data.quality_metrics?.bounding_box || null
                    }
                };
            }
            console.warn(`[REQ-ERROR] ${requestId} HTTP ${res.status}`);
            return { status: 'error' as const, faceCount: 0, qualityMetrics: { blurScore: 0, bboxSize: 0, yaw: 0, noseXRatio: 0.5, brightness: 0, contrast: 0, centerX: 0.5, centerY: 0.5, confidence: 0, boundingBox: null } };
        } catch (err: any) {
            clearTimeout(timeoutId);
            const isAbort = err?.name === 'AbortError' || controller.signal.aborted;
            if (isAbort) {
                console.warn(`[REQ-TIMEOUT] ${requestId} aborted after ${Date.now() - startTime}ms`);
                return { status: 'timeout' as const, faceCount: 0, qualityMetrics: { blurScore: 0, bboxSize: 0, yaw: 0, noseXRatio: 0.5, brightness: 0, contrast: 0, centerX: 0.5, centerY: 0.5, confidence: 0, boundingBox: null } };
            }
            console.error(`[REQ-NETWORK-ERROR] ${requestId}`, err);
            return { status: 'error' as const, faceCount: 0, qualityMetrics: { blurScore: 0, bboxSize: 0, yaw: 0, noseXRatio: 0.5, brightness: 0, contrast: 0, centerX: 0.5, centerY: 0.5, confidence: 0, boundingBox: null } };
        }
    },

    /**
     * Validates face quality & feature extractability via backend proxy without exposing raw embeddings to browser JS.
     */
    async extractFeatures(imageBlob: Blob): Promise<{
        embeddingExtracted: boolean;
        qualityMetrics: { blurScore: number; bboxSize: number; yaw: number; faceCount: number; noseXRatio?: number; brightness?: number; contrast?: number; centerX?: number; centerY?: number; confidence?: number; boundingBox?: { x: number; y: number; width: number; height: number; } | null; };
        engine: string;
    }> {
        try {
            const formData = new FormData();
            formData.append('file', imageBlob, 'frame.jpg');

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(new Error('Face feature extraction timed out after 20s')), 20000);

            const res = await fetch(`${BACKEND_BASE_URL}/api/biometric/extract-face`, {
                method: 'POST',
                headers: buildAuthHeaders(),
                body: formData,
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!res.ok) {
                let errorData: any = null;
                try {
                    errorData = await res.json();
                } catch { }

                if (res.status === 422 || res.status === 400) {
                    const code = errorData?.error?.code || 'FACE_QUALITY_INSUFFICIENT';
                    const msg = errorData?.error?.message || errorData?.detail || 'Captured face does not meet quality requirements.';
                    throw new Error(`[FEATURE_EXTRACTION_UNAVAILABLE] [${code}] ${msg}`);
                }
                if (res.status === 500) {
                    const msg = errorData?.error?.message || errorData?.detail || 'Face embedding inference failed.';
                    throw new Error(`[BIOMETRIC_ENGINE_ERROR] (HTTP 500) The biometric engine returned an internal error: ${msg}`);
                }
                throw new Error(`[BIOMETRIC_ENGINE_ERROR] (HTTP ${res.status}) Biometric service error.`);
            }

            const data = await res.json();
            return {
                embeddingExtracted: Boolean(data.embeddingExtracted),
                qualityMetrics: {
                    blurScore: data.quality_metrics?.blur_score || data.quality?.score || 0,
                    bboxSize: data.quality_metrics?.bbox_size || 0,
                    yaw: data.quality_metrics?.yaw || 0,
                    noseXRatio: data.quality_metrics?.nose_x_ratio ?? 0.5,
                    brightness: data.quality_metrics?.brightness || 0,
                    contrast: data.quality_metrics?.contrast || 0,
                    centerX: data.quality_metrics?.center_x ?? 0.5,
                    centerY: data.quality_metrics?.center_y ?? 0.5,
                    confidence: data.quality_metrics?.confidence || 0,
                    boundingBox: data.quality_metrics?.bounding_box || null,
                    faceCount: data.faceCount || data.face_count || 1
                },
                engine: data.engine || 'InsightFace'
            };
        } catch (e: any) {
            if (e?.message?.includes('[FEATURE_EXTRACTION_UNAVAILABLE]') || e?.message?.includes('[BIOMETRIC_ENGINE_ERROR]') || e?.message?.includes('[BIOMETRIC_ENGINE_UNAVAILABLE]')) {
                throw e;
            }
            const isAbort = e?.name === 'AbortError' || e?.message?.includes('aborted') || e?.message?.includes('abort');
            if (isAbort) {
                throw new Error(
                    '[BIOMETRIC_ENGINE_ERROR] Feature extraction timed out after 20s — the biometric engine may be overloaded or the image too large. Try again.'
                );
            }
            throw new Error(
                `[BIOMETRIC_ENGINE_UNAVAILABLE] The biometric service could not be reached (${e?.message || 'Connection refused'}).`
            );
        }
    },

    async verifyLiveCapture(
        profileId: string,
        imageBlobs: Blob[],
        challengeId: string,
        nonce: string
    ): Promise<FaceVerificationResult> {
        const evidenceId = `ev-face-${Date.now()}`;
        const verifiedAt = Date.now();

        try {
            const formData = new FormData();
            const payloadBlobs = imageBlobs.slice(0, 30);
            payloadBlobs.forEach((blob, index) => {
                formData.append('face', blob, `face_${index}.jpg`);
            });
            formData.append('challengeId', challengeId);
            formData.append('nonce', nonce);

            const requestId = `FACE-VERIFY-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            const token = sessionStorage.getItem('accessToken');
            const sessionId = sessionStorage.getItem('sessionId');
            const headers: any = {
                'x-request-id': requestId
            };
            if (token) headers['Authorization'] = `Bearer ${token}`;
            if (sessionId) headers['x-session-id'] = sessionId;

            const res = await fetch(`${BACKEND_BASE_URL}/api/biometric/verify`, {
                method: 'POST',
                headers,
                body: formData
            });

            const result = await res.json().catch(() => ({}));

            if (!res.ok) {
                let errorStatus: 'FAILED' | 'ERROR' | 'UNAVAILABLE' | 'INSUFFICIENT_DATA' | 'TIMEOUT' = 'FAILED';
                const isTimeout = res.status === 400 && result.message?.includes('timeout of 60000ms exceeded');

                if (res.status === 502 || res.status === 503 || result.error?.message?.includes('Engine unavailable')) {
                    errorStatus = 'UNAVAILABLE';
                } else if (isTimeout) {
                    errorStatus = 'TIMEOUT';
                } else if (result.message?.includes('Biometric profile not found')) {
                    errorStatus = 'FAILED';
                } else if (res.status === 400 && result.message?.includes('No face detected')) {
                    errorStatus = 'INSUFFICIENT_DATA';
                } else if (res.status >= 500) {
                    errorStatus = 'ERROR';
                }

                return {
                    status: errorStatus,
                    checks: {
                        cameraReady: true,
                        faceDetected: errorStatus !== 'INSUFFICIENT_DATA',
                        singleFace: true,
                        qualityPassed: errorStatus !== 'INSUFFICIENT_DATA',
                        livenessPassed: false,
                        matchPassed: false,
                        failureReason: result.message || result.error?.message || 'Verification failed'
                    },
                    modelVersion: MODEL_VERSION,
                    evidenceId,
                    verifiedAt
                };
            }

            const passed = result.success === true;
            const evidence = result.evidences?.[0];
            const failureReason = passed ? undefined : (evidence?.metadata?.reason || result.message || 'Face verification failed');

            return {
                status: passed ? 'PASSED' : 'FAILED',
                checks: {
                    cameraReady: true,
                    faceDetected: evidence?.status !== 'ERROR' && evidence?.metadata?.reason !== 'No face embedding extracted',
                    singleFace: true,
                    qualityPassed: evidence?.metadata?.reason !== 'FACE_QUALITY_INSUFFICIENT',
                    livenessPassed: passed || (evidence && evidence.status !== 'FAIL'),
                    matchPassed: passed,
                    failureReason
                },
                similarityScore: evidence?.similarityScore !== undefined ? evidence.similarityScore : (passed ? 0.99 : 0.0),
                qualityMetrics: evidence?.qualityMetrics || {},
                modelVersion: MODEL_VERSION,
                evidenceId,
                verifiedAt
            };
        } catch (err: any) {
            return {
                status: 'ERROR',
                checks: {
                    cameraReady: true,
                    faceDetected: false,
                    singleFace: false,
                    qualityPassed: false,
                    livenessPassed: false,
                    matchPassed: false,
                    failureReason: err?.message || 'Network error'
                },
                modelVersion: MODEL_VERSION,
                evidenceId,
                verifiedAt
            };
        }
    },

    async runEnrollmentCeremony(
        profileId: string,
        sampleBlobs: Blob[],
        precomputedSamples?: { step: string; blob: Blob; quality: number; timestamp: number; embedding?: number[] }[],
        enrollmentToken?: string,
        challengeId?: string,
        nonce?: string,
        consentAccepted: boolean = true
    ): Promise<EnrollmentCeremonyResult> {
        const items = precomputedSamples && precomputedSamples.length > 0
            ? precomputedSamples
            : sampleBlobs.map((blob, idx) => ({ step: `Pose ${idx + 1}`, blob, quality: 80, timestamp: Date.now(), embedding: undefined }));

        if (items.length === 0) {
            return { success: false, samplesProcessed: 0, error: '[INSUFFICIENT_SAMPLES] No poses captured.' };
        }
        if (!consentAccepted) {
            return { success: false, samplesProcessed: 0, error: '[CONSENT_REQUIRED] Explicit biometric consent is required.' };
        }

        try {
            const formData = new FormData();
            const payloadItems = items.slice(0, 10);
            payloadItems.forEach((item, idx) => {
                formData.append('face', item.blob, `face_${idx}.jpg`);
            });
            formData.append('consentAccepted', String(consentAccepted));

            if (challengeId && nonce) {
                formData.append('challengeId', challengeId);
                formData.append('nonce', nonce);
            }

            const token = sessionStorage.getItem('accessToken');
            const headers: Record<string, string> = {};
            if (enrollmentToken) {
                headers['x-enrollment-token'] = enrollmentToken;
            } else if (token) {
                headers['Authorization'] = `Bearer ${token}`;
            }

            const res = await fetch(`${BACKEND_BASE_URL}/api/biometric/register`, {
                method: 'POST',
                headers,
                body: formData
            });

            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                return { success: false, samplesProcessed: 1, error: `[VAULT_WRITE_FAILED] ${data.message || 'Server error'}` };
            }

            return {
                success: true,
                samplesProcessed: items.length,
                qualityScore: 90,
                referenceId: `ev-face-${Date.now()}`
            };
        } catch (e: any) {
            return { success: false, samplesProcessed: 0, error: `[VAULT_WRITE_FAILED] ${e?.message || 'Failed to send to backend'}` };
        }
    }
};
