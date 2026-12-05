import axios from "axios";
import FormData from "form-data";
import fs from "fs";
import { logger } from '../utils/logger';

const BIOMETRIC_URL = process.env.BIOMETRIC_SERVICE_URL || "http://127.0.0.1:5000";
const TIMEOUT_MS = 60000; // Increased to 60s for Whisper/ECAPA and Face processing
const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_UPLOAD_BYTES = 15 * 1024 * 1024;

import { NormalizedEvidence, EvidenceStatus, IdentityEvidence } from '../types/evidence';

export interface FaceQualityMetrics {
    blur_score: number;
    bbox_size: number;
    yaw: number;
    nose_x_ratio: number;
    brightness: number;
    contrast: number;
    center_x: number;
    center_y: number;
    confidence: number;
}

export class BiometricService {

    static isValidEmbedding(vec: unknown, expectedDim: number): vec is number[] {
        if (
            !Array.isArray(vec) ||
            vec.length !== expectedDim ||
            !vec.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
            return false;
        }
        const normSq = vec.reduce((acc, v) => acc + v * v, 0);
        return normSq > 1e-8;
    }

    static validateBufferSignature(header: Buffer, byteLength: number, kind: 'IMAGE' | 'AUDIO'): { valid: boolean; reason?: string } {
        const minBytes = kind === 'IMAGE' ? 64 : 44;
        const maxBytes = kind === 'IMAGE' ? MAX_IMAGE_UPLOAD_BYTES : MAX_AUDIO_UPLOAD_BYTES;
        if (byteLength < minBytes) {
            return { valid: false, reason: `${kind} upload too small or empty` };
        }
        if (byteLength > maxBytes) {
            return { valid: false, reason: `${kind} upload exceeds maximum allowed size` };
        }

        if (kind === 'IMAGE') {
            const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
            const isPng = header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            const isWebp = header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP';
            const isBmp = header[0] === 0x42 && header[1] === 0x4d;
            if (!isJpeg && !isPng && !isWebp && !isBmp) {
                return { valid: false, reason: 'Invalid image file signature (expected JPEG, PNG, WEBP, or BMP)' };
            }
        } else {
            const isWav = header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WAVE';
            const isOgg = header.subarray(0, 4).toString('ascii') === 'OggS';
            const isFlac = header.subarray(0, 4).toString('ascii') === 'fLaC';
            const isId3 = header.subarray(0, 3).toString('ascii') === 'ID3';
            const isWebm = header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
            const isMp3Sync = header[0] === 0xff && (header[1] & 0xe0) === 0xe0;
            if (!isWav && !isOgg && !isFlac && !isId3 && !isWebm && !isMp3Sync) {
                return { valid: false, reason: 'Invalid audio file signature (expected WAV, WebM, OGG, FLAC, or MP3)' };
            }
        }
        return { valid: true };
    }

    static validateUploadedFile(filePath: string, kind: 'IMAGE' | 'AUDIO'): { valid: boolean; reason?: string } {
        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) return { valid: false, reason: 'Invalid upload file reference' };

            const fd = fs.openSync(filePath, 'r');
            const header = Buffer.alloc(16);
            try {
                fs.readSync(fd, header, 0, 16, 0);
            } finally {
                fs.closeSync(fd);
            }

            return this.validateBufferSignature(header, stat.size, kind);
        } catch {
            return { valid: false, reason: `Unable to validate ${kind.toLowerCase()} upload` };
        }
    }

    static async getHealth(): Promise<any> {
        const response = await axios.get(`${BIOMETRIC_URL}/ready`, { timeout: 3500 });
        return response.data;
    }

    static async analyzeFrame(filePath: string, requestId: string = ''): Promise<any> {
        const form = new FormData();
        form.append('file', fs.createReadStream(filePath));
        const response = await axios.post(`${BIOMETRIC_URL}/analyze-frame`, form, {
            headers: {
                ...form.getHeaders(),
                'x-biometric-api-key': process.env.BIOMETRIC_API_KEY || '',
                ...(requestId ? { 'x-request-id': requestId } : {}),
            },
            timeout: 10000,
        });
        return response.data;
    }

    static async extractFaceRaw(filePath: string): Promise<any> {
        return this.executeWithBackoff('POST', '/extract-face', filePath, false, 'FACE');
    }

    private static async executeWithBackoff(
        method: 'POST',
        endpoint: string,
        filePath: string,
        allowRetries: boolean,
        modality: 'FACE' | 'VOICE'
    ): Promise<any> {
        const maxAttempts = allowRetries ? 3 : 1;
        let attempt = 1;

        while (attempt <= maxAttempts) {
            const form = new FormData();
            form.append("file", fs.createReadStream(filePath));

            try {
                const response = await axios.request({
                    method,
                    url: `${BIOMETRIC_URL}${endpoint}`,
                    data: form,
                    headers: {
                        ...form.getHeaders(),
                        'x-biometric-api-key': process.env.BIOMETRIC_API_KEY || ''
                    },
                    timeout: TIMEOUT_MS
                });
                return response.data;
            } catch (error: any) {
                const isTransient = this.isTransientError(error);
                if (isTransient && attempt < maxAttempts) {
                    const delayMs = 500 * Math.pow(2, attempt - 1);
                    logger.warn(`[BiometricService] ${modality} request failed (attempt ${attempt}/${maxAttempts}). Retrying in ${delayMs}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                    attempt++;
                } else {
                    throw error;
                }
            }
        }
    }

    private static isTransientError(error: any): boolean {
        if (!error.response) {
            // Network errors
            return error.code === 'ECONNABORTED' || error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT';
        }
        // Server errors that might be transient
        const status = error.response.status;
        return status === 502 || status === 503 || status === 504;
    }

    /**
     * Extracts a Face embedding and wraps it in a IdentityEvidence contract.
     * Note: Typically used during Enrollment, or Verification if local DB matching is preferred.
     */
    static async extractFace(filePath: string, isEnrollment: boolean = false): Promise<NormalizedEvidence> {
        try {
            const data = await this.executeWithBackoff('POST', '/extract-face', filePath, !isEnrollment, 'FACE');
            if (!this.isValidEmbedding(data?.embedding, 512)) {
                return {
                    source: 'BiometricService',
                    category: 'HUMAN',
                    modality: 'FACE',
                    status: 'ERROR',
                    confidence: 0,
                    quality: 0,
                    timestamp: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
                    isContradictory: false,
                    isSpoofed: false,
                    modelVersion: data?.model?.version || '1.2.0',
                    metadata: { reason: 'Malformed face embedding vector from biometric service' }
                };
            }

            return {
                source: 'BiometricService',
                category: 'HUMAN',
                modality: 'FACE',
                status: 'PASS',
                confidence: data.quality_metrics?.confidence || 0,
                quality: data.quality?.score || 0,
                timestamp: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
                isContradictory: false,
                isSpoofed: false,
                modelVersion: data.model?.version || '1.2.0',
                metadata: {
                    padCapability: data.pad_capability || 'NONE_SINGLE_FRAME',
                    antiSpoofVerified: false,
                    challengePassed: !isEnrollment ? false : true,
                    rawEmbedding: data.embedding
                }
            };
        } catch (error: any) {
            logger.error(`[BiometricService] Extract face failed: ${error.message}`);

            if (error.response && error.response.data && error.response.data.error) {
                const code = error.response.data.error.code;
                if (code === 'SPOOF_DETECTED') {
                    return {
                        source: 'BiometricService',
                        category: 'HUMAN',
                        modality: 'FACE',
                        status: 'FAIL',
                        confidence: 0,
                        quality: 0,
                        timestamp: new Date().toISOString(),
                        expiresAt: new Date().toISOString(),
                        isContradictory: false,
                        isSpoofed: true,
                        modelVersion: '1.2.0',
                        metadata: { liveness: false }
                    };
                }
                if (code === 'NO_FACE_DETECTED') {
                    return {
                        source: 'BiometricService',
                        category: 'HUMAN',
                        modality: 'FACE',
                        status: 'INSUFFICIENT_DATA',
                        confidence: 0,
                        quality: 0,
                        timestamp: new Date().toISOString(),
                        expiresAt: new Date().toISOString(),
                        isContradictory: false,
                        isSpoofed: false,
                        modelVersion: '1.2.0',
                        metadata: {}
                    };
                }
            }
            return this.handlePythonError('FACE', error);
        }
    }

    /**
     * Extracts Face embedding and checks Liveness over a sequence of frames.
     */
    static async analyzeLivenessSequence(filePaths: string[], expectedSequence: string[], requestId: string = ''): Promise<NormalizedEvidence> {
        let attempt = 1;
        const maxAttempts = 3;

        while (attempt <= maxAttempts) {
            const form = new FormData();
            for (const path of filePaths) {
                form.append("files", fs.createReadStream(path));
            }
            form.append("expected_sequence", JSON.stringify(expectedSequence));

            try {
                const response = await axios({
                    method: 'POST',
                    url: `${BIOMETRIC_URL}/analyze-sequence`,
                    data: form,
                    headers: {
                        ...form.getHeaders(),
                        'x-biometric-api-key': process.env.BIOMETRIC_API_KEY || '',
                        'x-request-id': requestId
                    },
                    timeout: 60000 // Give 60 seconds for multi-frame analysis on slower hardware
                });

                const data = response.data;
                const spoofed = data?.spoof_detected === true || (typeof data?.liveness === 'number' && data.liveness < 0.3);
                const validEmbedding = this.isValidEmbedding(data?.embedding, 512);

                return {
                    source: 'BiometricService',
                    category: 'HUMAN',
                    modality: 'FACE',
                    status: data?.success && validEmbedding ? 'PASS' : 'INSUFFICIENT_DATA',
                    confidence: data?.success && validEmbedding ? 0.99 : 0.0,
                    quality: 80, // Default quality
                    timestamp: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
                    isContradictory: false,
                    isSpoofed: spoofed,
                    liveness: data?.liveness,
                    modelVersion: '1.2.0',
                    metadata: {
                        livenessScore: data?.liveness,
                        padCapability: data?.pad_capability || 'HEURISTIC_MOTION_VARIANCE_ONLY',
                        antiSpoofVerified: Boolean(data?.anti_spoof_verified),
                        metrics: data?.metrics,
                        ...(validEmbedding ? { rawEmbedding: data.embedding } : { reason: data?.error || 'Missing or malformed face embedding' })
                    }
                };
            } catch (error: any) {
                const isTransient = this.isTransientError(error);
                if (isTransient && attempt < maxAttempts) {
                    const delayMs = 500 * Math.pow(2, attempt - 1);
                    logger.warn(`[BiometricService] Analyze sequence request failed (attempt ${attempt}/${maxAttempts}). Retrying in ${delayMs}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                    attempt++;
                } else {
                    const rawData = error.response?.data ? JSON.stringify(error.response.data) : "No response data";
                    const pythonError = error.response?.data?.error?.message || error.message;
                    logger.error(`[BiometricService] Failed to analyze liveness sequence. Raw Data: ${rawData}`);
                    throw new Error(`Face analysis failed: ${pythonError} (Raw: ${rawData})`);
                }
            }
        }
        throw new Error('Failed to analyze sequence after retries');
    }

    /**
     * Extracts a Voice embedding and wraps it in an IdentityEvidence contract.
     * Note: Typically used during Enrollment, or Verification if local DB matching is preferred.
     */
    static async extractVoice(filePath: string, isEnrollment: boolean = false): Promise<NormalizedEvidence> {
        try {
            const data = await this.executeWithBackoff('POST', '/extract-voice-embedding', filePath, !isEnrollment, 'VOICE');
            if (!this.isValidEmbedding(data?.embedding, 192)) {
                return {
                    source: 'BiometricService',
                    category: 'HUMAN',
                    modality: 'VOICE',
                    status: 'ERROR',
                    confidence: 0,
                    quality: 0,
                    timestamp: new Date().toISOString(),
                    expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
                    isContradictory: false,
                    isSpoofed: false,
                    modelVersion: data?.model?.name || 'spkrec-ecapa-voxceleb',
                    metadata: { reason: 'Malformed voice embedding vector from biometric service' }
                };
            }

            return {
                source: 'BiometricService',
                category: 'HUMAN',
                modality: 'VOICE',
                status: 'PASS',
                confidence: data.confidence || 0,
                quality: data.quality?.score || data.quality || 0,
                timestamp: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
                isContradictory: false,
                isSpoofed: false,
                modelVersion: data.model?.name || 'spkrec-ecapa-voxceleb',
                metadata: {
                    padCapability: data.pad_capability || 'PHRASE_CHALLENGE_ONLY',
                    antiSpoofVerified: Boolean(data.anti_spoof_verified),
                    challengePassed: false,
                    rawEmbedding: data.embedding,
                    rawText: data.raw_text,
                    normalizedText: data.normalized_text,
                    totalDuration: data.metrics?.total_duration || 0,
                    speechDuration: data.metrics?.speech_duration || 0,
                    speechRatio: data.metrics?.speech_ratio || 0
                }
            };
        } catch (error: any) {
            return this.handlePythonError('VOICE', error);
        }
    }



    /**
     * Maps Python service failures to the strict IdentityEvidence contract.
     */
    private static handlePythonError(modality: 'FACE' | 'VOICE', error: any): NormalizedEvidence {
        let status: EvidenceStatus = 'ERROR';
        let reason = error.message;
        let isSpoofed = false;

        if (error.code === 'ECONNABORTED' || error.code === 'ECONNREFUSED') {
            status = 'UNAVAILABLE';
            reason = 'Biometric Service Offline or Timeout';
        } else if (error.response) {
            // Python returned an explicit HTTP error (e.g., 400 Bad Request, 422 Unprocessable, 404 Not Found)
            if (error.response.status === 422 || error.response.status === 400) {
                const code = error.response.data?.error?.code;
                if (code === 'NO_FACE_DETECTED' || code === 'MULTIPLE_FACES') {
                    status = 'INSUFFICIENT_DATA';
                } else if (code === 'SPOOF_DETECTED') {
                    status = 'FAIL';
                    isSpoofed = true;
                } else if (code === 'FACE_QUALITY_INSUFFICIENT') {
                    status = 'INSUFFICIENT_DATA';
                } else {
                    status = 'INSUFFICIENT_DATA'; // Generic bad input
                }
                reason = error.response.data?.error?.message || error.response.data?.detail || 'Invalid Biometric Input';
            } else if (error.response.status === 404) {
                status = 'FAIL';
                reason = 'No Enrollment Found';
            } else if (error.response.status === 503) {
                status = 'UNAVAILABLE';
                reason = error.response.data?.error?.message || 'Biometric Model Not Ready or Service Unavailable';
            } else if (error.response.status >= 500) {
                status = 'ERROR';
                reason = 'Biometric Service Internal Error';
            }
        }

        logger.warn(`[BiometricService] ${modality} check failed -> ${status}: ${reason}`);

        return {
            source: 'BiometricService',
            category: 'HUMAN',
            modality,
            status,
            confidence: 0,
            quality: 0,
            timestamp: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
            isContradictory: false, // If it errored or spoofed, it's not a verified mismatch
            isSpoofed,
            modelVersion: 'unknown',
            metadata: {
                liveness: !isSpoofed,
                antiSpoof: !isSpoofed,
                challengePassed: false,
                reason
            }
        };
    }
}
