import { Request, Response } from 'express';
import fs from 'fs';
import prisma from '../prisma';
import { BiometricService } from '../services/biometric.service';
import { logger } from '../utils/logger';
import { NormalizedEvidence } from '../types/evidence';
import { CryptoService } from '../services/crypto.service';
import { ChallengeService } from '../services/challenge.service';
import { RefreshTokenService } from '../services/refreshToken.service';
import { logEvent } from '../services/audit.service';
import { fuzzyPhraseMatch } from '../utils/similarity';

const DUPLICATE_TEMPLATE_THRESHOLD = parseFloat(process.env.BIOMETRIC_DUPLICATE_THRESHOLD || '0.90');

export function cosineSimilarity(emb1: number[], emb2: number[]): number {
    if (!emb1 || !emb2 || emb1.length === 0 || emb2.length === 0 || emb1.length !== emb2.length) {
        return 0;
    }
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < emb1.length; i++) {
        dotProduct += emb1[i] * emb2[i];
        normA += emb1[i] * emb1[i];
        normB += emb2[i] * emb2[i];
    }
    if (normA <= 0 || normB <= 0) {
        return 0;
    }
    const val = dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
    return isNaN(val) ? 0 : val;
}

function cleanupFiles(filesList: Array<{ path?: string } | undefined>): void {
    for (const f of filesList) {
        if (f?.path && fs.existsSync(f.path)) {
            try {
                fs.unlinkSync(f.path);
            } catch {
                // ignore unlink errors
            }
        }
    }
}

async function ensureBiometricConsent(
    userId: string,
    modality: 'face' | 'voice',
    explicitFlag: unknown,
    ipAddress: string
): Promise<{ allowed: boolean; status?: number; message?: string }> {
    if (explicitFlag === false || explicitFlag === 'false') {
        return { allowed: false, status: 403, message: 'Biometric enrollment denied: explicit user consent was declined.' };
    }

    const explicitAccepted = explicitFlag === true || explicitFlag === 'true';
    const existing = await prisma.biometricConsent.findUnique({ where: { userId } });

    if (explicitAccepted) {
        await prisma.biometricConsent.upsert({
            where: { userId },
            update: {
                ...(modality === 'face' ? { faceConsent: true } : { voiceConsent: true }),
                withdrawnAt: null,
                consentedAt: existing?.consentedAt || new Date(),
                ipAddress,
            },
            create: {
                userId,
                faceConsent: modality === 'face',
                voiceConsent: modality === 'voice',
                consentedAt: new Date(),
                ipAddress,
            },
        });
        await logEvent({
            action: 'BIOMETRIC_CONSENT_RECORDED',
            userId,
            metadata: { modality, consentVersion: '1.0' },
            ipAddress,
        });
        return { allowed: true };
    }

    if (!existing) {
        return { allowed: false, status: 403, message: 'Explicit user consent is required for biometric enrollment.' };
    }
    if (existing.withdrawnAt !== null) {
        return { allowed: false, status: 403, message: 'Biometric consent has been withdrawn. Renew consent to enroll.' };
    }
    const hasModalityConsent = modality === 'face' ? existing.faceConsent : existing.voiceConsent;
    if (!hasModalityConsent) {
        return { allowed: false, status: 403, message: `Explicit ${modality} biometric consent is required.` };
    }
    return { allowed: true };
}

async function detectDuplicateBiometric(
    currentUserId: string,
    modality: 'face' | 'voice',
    candidateEmbedding: number[]
): Promise<boolean> {
    const others = await prisma.biometricProfile.findMany({
        where: {
            userId: { not: currentUserId },
            ...(modality === 'face' ? { faceTemplate: { not: null } } : { voiceTemplate: { not: null } }),
        },
        select: {
            userId: true,
            faceTemplate: modality === 'face',
            voiceTemplate: modality === 'voice',
        },
        take: 250,
    });

    for (const profile of others) {
        const cipher = modality === 'face' ? profile.faceTemplate : profile.voiceTemplate;
        if (!cipher) continue;
        try {
            const otherEmbedding = JSON.parse(CryptoService.decryptTemplate(cipher));
            if (Array.isArray(otherEmbedding) && otherEmbedding.length === candidateEmbedding.length) {
                const sim = cosineSimilarity(candidateEmbedding, otherEmbedding);
                if (sim >= DUPLICATE_TEMPLATE_THRESHOLD) {
                    return true;
                }
            }
        } catch {
            // Skip malformed historical templates
        }
    }
    return false;
}

export const registerBiometric = async (req: Request, res: Response) => {
    const files = (req.files as { [fieldname: string]: Express.Multer.File[] }) || {};
    const allUploaded = Object.values(files).flat();

    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "Unauthorized: Missing user context or enrollment token" });
        }

        const ipAddress = req.ip || 'unknown';
        const consentFlag = req.body?.consentAccepted ?? req.body?.consent;
        const updateData: any = { consentVersion: '1.0' };
        let faceEnrolled = false;
        let voiceEnrolled = false;

        // 1. Enroll Face
        if (files['face']?.[0]) {
            const consentCheck = await ensureBiometricConsent(userId, 'face', consentFlag, ipAddress);
            if (!consentCheck.allowed) {
                return res.status(consentCheck.status || 403).json({ success: false, message: consentCheck.message });
            }

            const fileCheck = BiometricService.validateUploadedFile(files['face'][0].path, 'IMAGE');
            if (!fileCheck.valid) {
                return res.status(400).json({ success: false, message: fileCheck.reason || "Invalid face image upload" });
            }

            const faceResult = await BiometricService.extractFace(files['face'][0].path, true);
            if (faceResult.status !== 'PASS' || !BiometricService.isValidEmbedding(faceResult.metadata?.rawEmbedding, 512)) {
                const specificError = faceResult.metadata?.reason || (faceResult as any).reason || "Face enrollment failed";
                const outEvidence = { ...faceResult, metadata: { ...faceResult.metadata } };
                delete outEvidence.metadata?.rawEmbedding;
                return res.status(400).json({
                    success: false,
                    message: specificError,
                    evidence: outEvidence
                });
            }

            const isDuplicate = await detectDuplicateBiometric(userId, 'face', faceResult.metadata.rawEmbedding);
            if (isDuplicate) {
                await prisma.securityEvent.create({
                    data: {
                        userId,
                        severity: 'HIGH',
                        description: 'Duplicate face biometric enrollment attempt rejected across accounts.',
                    }
                });
                return res.status(409).json({
                    success: false,
                    message: 'Conflict: Biometric face template matches an existing enrolled identity.',
                });
            }

            updateData.faceTemplate = CryptoService.encryptTemplate(JSON.stringify(faceResult.metadata.rawEmbedding));
            updateData.faceConsentAt = new Date();
            faceEnrolled = true;
        }

        // 2. Enroll Voice
        if (files['voice']?.[0]) {
            const consentCheck = await ensureBiometricConsent(userId, 'voice', consentFlag, ipAddress);
            if (!consentCheck.allowed) {
                return res.status(consentCheck.status || 403).json({ success: false, message: consentCheck.message });
            }

            const fileCheck = BiometricService.validateUploadedFile(files['voice'][0].path, 'AUDIO');
            if (!fileCheck.valid) {
                return res.status(400).json({ success: false, message: fileCheck.reason || "Invalid voice audio upload" });
            }

            const voiceResult = await BiometricService.extractVoice(files['voice'][0].path, true);
            if (voiceResult.status !== 'PASS' || !BiometricService.isValidEmbedding(voiceResult.metadata?.rawEmbedding, 192)) {
                const specificError = voiceResult.metadata?.reason || (voiceResult as any).reason || "Voice enrollment failed";
                const outEvidence = { ...voiceResult, metadata: { ...voiceResult.metadata } };
                delete outEvidence.metadata?.rawEmbedding;
                return res.status(400).json({
                    success: false,
                    message: specificError,
                    evidence: outEvidence
                });
            }

            const isDuplicateVoice = await detectDuplicateBiometric(userId, 'voice', voiceResult.metadata.rawEmbedding);
            if (isDuplicateVoice) {
                await prisma.securityEvent.create({
                    data: {
                        userId,
                        severity: 'HIGH',
                        description: 'Duplicate voice biometric enrollment attempt rejected across accounts.',
                    }
                });
                return res.status(409).json({
                    success: false,
                    message: 'Conflict: Biometric voice template matches an existing enrolled identity.',
                });
            }

            updateData.voiceTemplate = CryptoService.encryptTemplate(JSON.stringify(voiceResult.metadata.rawEmbedding));
            updateData.voiceConsentAt = new Date();
            voiceEnrolled = true;
        }

        if (!faceEnrolled && !voiceEnrolled) {
            return res.status(400).json({ success: false, message: "No usable biometric data provided" });
        }

        // 3. Store Biometric Profile & Enrollment State
        await prisma.biometricProfile.upsert({
            where: { userId },
            update: updateData,
            create: {
                userId,
                ...updateData
            }
        });

        await prisma.enrollmentState.upsert({
            where: { userId },
            update: {
                ...(faceEnrolled && { faceEnrolled: true }),
                ...(voiceEnrolled && { voiceEnrolled: true })
            },
            create: {
                userId,
                faceEnrolled,
                voiceEnrolled
            }
        });

        await logEvent({
            action: 'BIOMETRIC_ENROLLED',
            userId,
            metadata: { faceEnrolled, voiceEnrolled },
            ipAddress,
        });

        res.json({
            success: true,
            message: "Biometrics registered successfully",
            sampleCount: 1
        });
    } catch (error: any) {
        logger.error("Registration Error:", error);
        res.status(500).json({ success: false, message: "Internal Server Error" });
    } finally {
        cleanupFiles(allUploaded);
    }
};

export const validateVoiceSample = async (req: Request, res: Response) => {
    const files = (req.files as { [fieldname: string]: Express.Multer.File[] }) || {};
    const allUploaded = Object.values(files).flat();

    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "Unauthorized: Missing user context" });
        }

        const ipAddress = req.ip || 'unknown';
        const consentCheck = await ensureBiometricConsent(userId, 'voice', req.body?.consentAccepted ?? req.body?.consent, ipAddress);
        if (!consentCheck.allowed) {
            return res.status(consentCheck.status || 403).json({ success: false, message: consentCheck.message });
        }

        const { challengeId, nonce } = req.body;
        if (!challengeId || !nonce) {
            return res.status(400).json({ success: false, message: "Missing challenge phrase context." });
        }

        if (!files['voice']?.[0]) {
            return res.status(400).json({ success: false, message: "VOICE_AUDIO_INVALID" });
        }

        const fileCheck = BiometricService.validateUploadedFile(files['voice'][0].path, 'AUDIO');
        if (!fileCheck.valid) {
            return res.status(400).json({ success: false, message: "VOICE_AUDIO_INVALID", detail: fileCheck.reason });
        }

        let targetPhrase = "";
        try {
            const verifyChallengeResult = await ChallengeService.verifyAndConsumeChallenge(challengeId, nonce, undefined, userId);
            targetPhrase = verifyChallengeResult.sequence[0];
        } catch (e: any) {
            return res.status(400).json({ success: false, message: e.message || "Invalid or expired challenge." });
        }

        const voiceResult = await BiometricService.extractVoice(files['voice'][0].path, true);
        if (voiceResult.status !== 'PASS' || !BiometricService.isValidEmbedding(voiceResult.metadata?.rawEmbedding, 192)) {
            return res.status(400).json({ success: false, message: "VOICE_EMBEDDING_INVALID" });
        }

        const transcript = voiceResult.metadata.normalizedText;
        if (!transcript || transcript.trim().length === 0) {
            return res.status(400).json({ success: false, message: "VOICE_SPEECH_NOT_DETECTED" });
        }

        if (!fuzzyPhraseMatch(targetPhrase, transcript)) {
            return res.status(400).json({ success: false, message: "VOICE_PHRASE_MISMATCH" });
        }

        // Bind encrypted sample token strictly to userId + challengeId + 15-min expiry
        const sealedSample = CryptoService.encryptTemplate(
            JSON.stringify({
                userId,
                challengeId,
                issuedAtMs: Date.now(),
                expMs: Date.now() + 15 * 60 * 1000,
                embedding: voiceResult.metadata.rawEmbedding,
            })
        );
        return res.json({ success: true, sample: sealedSample });
    } catch (e: any) {
        logger.error("validateVoiceSample Error:", e);
        return res.status(500).json({ success: false, message: "Internal Server Error" });
    } finally {
        cleanupFiles(allUploaded);
    }
};

export const finalizeVoiceEnrollment = async (req: Request, res: Response) => {
    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "Unauthorized: Missing user context or enrollment token" });
        }

        const ipAddress = req.ip || 'unknown';
        const consentCheck = await ensureBiometricConsent(userId, 'voice', req.body?.consentAccepted ?? req.body?.consent, ipAddress);
        if (!consentCheck.allowed) {
            return res.status(consentCheck.status || 403).json({ success: false, message: consentCheck.message });
        }

        const { samples } = req.body;
        if (!samples || !Array.isArray(samples) || samples.length < 5) {
            return res.status(400).json({ success: false, message: "Insufficient samples. 5 samples are required." });
        }

        const embeddings: number[][] = [];
        const seenChallenges = new Set<string>();
        const now = Date.now();

        for (const enc of samples) {
            try {
                const decoded = JSON.parse(CryptoService.decryptTemplate(enc));
                if (Array.isArray(decoded)) {
                    // Reject unbound raw sample arrays
                    return res.status(400).json({ success: false, message: "Unbound sample token rejected; re-record samples." });
                }
                if (
                    !decoded ||
                    decoded.userId !== userId ||
                    typeof decoded.expMs !== 'number' ||
                    now > decoded.expMs ||
                    typeof decoded.challengeId !== 'string' ||
                    !BiometricService.isValidEmbedding(decoded.embedding, 192)
                ) {
                    return res.status(400).json({ success: false, message: "Invalid, expired, or mismatched voice sample token" });
                }
                if (seenChallenges.has(decoded.challengeId)) {
                    return res.status(400).json({ success: false, message: "Duplicate voice sample replay rejected" });
                }
                seenChallenges.add(decoded.challengeId);
                embeddings.push(decoded.embedding);
            } catch {
                return res.status(400).json({ success: false, message: "Invalid or corrupted sample token" });
            }
        }

        const dim = embeddings[0].length;
        const centroid = new Array(dim).fill(0);
        for (const emb of embeddings) {
            if (emb.length !== dim) {
                return res.status(400).json({ success: false, message: "Embedding dimension mismatch" });
            }
            for (let j = 0; j < dim; j++) centroid[j] += emb[j];
        }
        for (let j = 0; j < dim; j++) centroid[j] /= embeddings.length;

        let minSim = 1.0;
        let outlierIndex = -1;
        for (let i = 0; i < embeddings.length; i++) {
            const sim = cosineSimilarity(embeddings[i], centroid);
            if (sim < minSim) {
                minSim = sim;
                outlierIndex = i;
            }
        }

        if (minSim < 0.60) {
            return res.status(400).json({
                success: false,
                message: "A voice sample varied too much from the others. Please record it again clearly.",
                outlierIndex
            });
        }

        let norm = 0;
        for (let j = 0; j < dim; j++) norm += centroid[j] * centroid[j];
        norm = Math.sqrt(norm);
        if (norm > 0) {
            for (let j = 0; j < dim; j++) centroid[j] /= norm;
        }

        const isDuplicateVoice = await detectDuplicateBiometric(userId, 'voice', centroid);
        if (isDuplicateVoice) {
            await prisma.securityEvent.create({
                data: {
                    userId,
                    severity: 'HIGH',
                    description: 'Duplicate voice centroid detected across accounts during finalization.',
                }
            });
            return res.status(409).json({
                success: false,
                message: 'Conflict: Voice biometric profile matches an existing enrolled identity.',
            });
        }

        const encryptedVoice = CryptoService.encryptTemplate(JSON.stringify(centroid));

        await prisma.biometricProfile.upsert({
            where: { userId },
            update: { voiceTemplate: encryptedVoice, voiceConsentAt: new Date(), consentVersion: '1.0' },
            create: { userId, voiceTemplate: encryptedVoice, voiceConsentAt: new Date(), consentVersion: '1.0' }
        });

        await prisma.enrollmentState.upsert({
            where: { userId },
            update: { voiceEnrolled: true },
            create: { userId, voiceEnrolled: true }
        });

        await logEvent({
            action: 'BIOMETRIC_VOICE_ENROLLED',
            userId,
            metadata: { sampleCount: samples.length },
            ipAddress,
        });

        res.json({ success: true, message: "Voice profile created successfully", sampleCount: samples.length });
    } catch (error: any) {
        logger.error("Finalize Enrollment Error:", error);
        res.status(500).json({ success: false, message: "Internal Server Error" });
    }
};

export const verifyBiometric = async (req: Request, res: Response) => {
    const files = (req.files as { [fieldname: string]: Express.Multer.File[] }) || {};
    const allUploaded = Object.values(files).flat();

    try {
        const userId = req.user!.id;
        const ipAddress = req.ip || 'unknown';

        // 1. Check Biometric Lockout Status (ENFORCED)
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || user.status === 'DISABLED' || user.status === 'LOCKED') {
            return res.status(403).json({ success: false, message: 'Account unavailable or locked' });
        }
        if (user.biometricLockedUntil && user.biometricLockedUntil > new Date()) {
            const remaining = Math.ceil((user.biometricLockedUntil.getTime() - Date.now()) / 1000 / 60);
            await logEvent({
                action: 'BIOMETRIC_VERIFY_LOCKED_OUT',
                userId,
                metadata: { remainingMinutes: remaining },
                ipAddress,
            });
            return res.status(403).json({
                success: false,
                message: `Biometric authentication locked. Try again in ${remaining} minutes.`,
                lockout: true
            });
        }

        const profile = await prisma.biometricProfile.findUnique({ where: { userId } });
        if (!profile) {
            return res.status(404).json({ success: false, message: "Biometric profile not found" });
        }

        if (!files['face']?.length && !files['voice']?.length) {
            return res.status(400).json({ success: false, message: "No biometric sample files supplied" });
        }

        const evidences: NormalizedEvidence[] = [];
        const sessionId = (req.user?.sessionId || req.headers['x-session-id']) as string;

        // 2. Verify Face
        if (files['face'] && files['face'].length > 0) {
            const requestId = (req.headers['x-request-id'] as string) || `FACE-VERIFY-${Date.now()}`;
            const { challengeId, nonce } = req.body;

            if (!challengeId || !nonce) {
                return res.status(400).json({ success: false, message: "Missing challengeId or nonce for liveness verification" });
            }

            for (const f of files['face']) {
                const fileCheck = BiometricService.validateUploadedFile(f.path, 'IMAGE');
                if (!fileCheck.valid) {
                    return res.status(400).json({ success: false, message: fileCheck.reason || "Invalid face upload" });
                }
            }

            try {
                await ChallengeService.verifyAndConsumeChallenge(challengeId, nonce, sessionId);
            } catch (err: any) {
                return res.status(400).json({ success: false, message: err.message });
            }

            const sequenceChallenge = await prisma.livenessChallenge.findUnique({ where: { id: challengeId } });
            const sequence: string[] = sequenceChallenge ? JSON.parse(sequenceChallenge.sequence) : [];
            const filePaths = files['face'].map(f => f.path);

            const faceResult = await BiometricService.analyzeLivenessSequence(filePaths, sequence, requestId);

            if (faceResult.status === 'PASS') {
                if (!profile.faceTemplate) {
                    faceResult.status = 'FAIL';
                    faceResult.metadata = { ...(faceResult.metadata || {}), reason: 'No enrolled face template found' };
                    faceResult.confidence = 0;
                    (faceResult as any).similarityScore = 0;
                } else if (!BiometricService.isValidEmbedding(faceResult.metadata?.rawEmbedding, 512)) {
                    faceResult.status = 'FAIL';
                    faceResult.metadata = { ...(faceResult.metadata || {}), reason: 'No valid face embedding extracted' };
                    faceResult.confidence = 0;
                    (faceResult as any).similarityScore = 0;
                } else {
                    try {
                        const storedTemplate = JSON.parse(CryptoService.decryptTemplate(profile.faceTemplate));
                        const similarity = cosineSimilarity(faceResult.metadata.rawEmbedding, storedTemplate);
                        const envThreshold = process.env.FACE_SIMILARITY_THRESHOLD;
                        const threshold = envThreshold ? parseFloat(envThreshold) : 0.50;

                        if (!faceResult.metadata) faceResult.metadata = {};
                        (faceResult.metadata as any).similarityScore = similarity;
                        (faceResult as any).similarityScore = similarity;

                        if (similarity >= threshold) {
                            faceResult.status = 'PASS';
                            faceResult.confidence = similarity;
                        } else {
                            faceResult.status = 'FAIL';
                            faceResult.metadata.reason = `Face Mismatch (Similarity: ${similarity.toFixed(4)})`;
                            faceResult.confidence = 0;
                        }
                    } catch (e) {
                        logger.error("[Biometric Verification] Error decrypting or verifying face template:", e);
                        faceResult.status = 'ERROR';
                        faceResult.metadata = { ...(faceResult.metadata || {}), reason: 'Decryption or Verification Failure' };
                        (faceResult as any).similarityScore = 0;
                    }
                }
            } else {
                (faceResult as any).similarityScore = 0;
            }

            if (faceResult.metadata) delete faceResult.metadata.rawEmbedding;
            evidences.push(faceResult);
        }

        // 3. Verify Voice
        if (files['voice']?.[0]) {
            const fileCheck = BiometricService.validateUploadedFile(files['voice'][0].path, 'AUDIO');
            if (!fileCheck.valid) {
                return res.status(400).json({ success: false, message: fileCheck.reason || "Invalid audio upload" });
            }

            try {
                if (!profile.voiceTemplate) {
                    throw new Error("No enrolled voice template found");
                }

                const { challengeId, nonce } = req.body;
                if (!challengeId || !nonce) {
                    throw new Error("Missing challengeId or nonce for voice verification");
                }

                const verifyChallengeResult = await ChallengeService.verifyAndConsumeChallenge(challengeId, nonce, sessionId);
                const targetPhrase = verifyChallengeResult.sequence[0];

                const storedTemplate = JSON.parse(CryptoService.decryptTemplate(profile.voiceTemplate));
                if (!BiometricService.isValidEmbedding(storedTemplate, 192)) {
                    throw new Error("Corrupted encrypted voice template");
                }

                const voiceResult = await BiometricService.extractVoice(files['voice'][0].path);

                if (voiceResult.status === 'PASS' && BiometricService.isValidEmbedding(voiceResult.metadata?.rawEmbedding, 192)) {
                    const similarity = cosineSimilarity(voiceResult.metadata.rawEmbedding, storedTemplate);
                    const envThreshold = process.env.VOICE_SIMILARITY_THRESHOLD;
                    const threshold = envThreshold ? parseFloat(envThreshold) : 0.40;

                    if (!voiceResult.metadata) voiceResult.metadata = {};
                    let phraseMatched = false;
                    if (typeof voiceResult.metadata.normalizedText === 'string') {
                        phraseMatched = fuzzyPhraseMatch(targetPhrase, voiceResult.metadata.normalizedText);
                    }

                    if (similarity >= threshold && phraseMatched) {
                        voiceResult.status = 'PASS';
                        voiceResult.confidence = similarity;
                        voiceResult.metadata.similarityScore = similarity;
                        voiceResult.metadata.thresholdCalibrated = true;
                        voiceResult.metadata.comparisonPerformed = true;
                        voiceResult.metadata.phraseMatched = true;
                        voiceResult.metadata.challengeValid = true;
                    } else {
                        voiceResult.status = 'FAIL';
                        voiceResult.metadata.reason = !phraseMatched
                            ? `Voice phrase mismatch.`
                            : `Voice Mismatch (Similarity: ${similarity.toFixed(4)})`;
                        voiceResult.confidence = 0;
                        voiceResult.metadata.phraseMatched = phraseMatched;
                        voiceResult.metadata.challengeValid = true;
                    }
                    delete voiceResult.metadata.rawEmbedding;
                } else {
                    voiceResult.status = voiceResult.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'FAIL';
                    if (!voiceResult.metadata) voiceResult.metadata = {};
                    if (!voiceResult.metadata.reason) {
                        voiceResult.metadata.reason = 'Voice embedding extraction failed';
                    }
                    delete voiceResult.metadata.rawEmbedding;
                }

                evidences.push(voiceResult);
            } catch (err: any) {
                logger.error("[Biometric Verification] Voice verification failed:", err);
                evidences.push({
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
                    modelVersion: 'unknown',
                    metadata: { reason: err.message }
                });
            }
        }

        // Strict Defense: ensure no rawEmbedding ever survives into API response
        for (const ev of evidences) {
            if (ev.metadata && 'rawEmbedding' in ev.metadata) {
                delete ev.metadata.rawEmbedding;
            }
        }

        const facePassed = files['face']?.[0] ? evidences.some(e => e.modality === 'FACE' && e.status === 'PASS') : true;
        const voicePassed = files['voice']?.[0] ? evidences.some(e => e.modality === 'VOICE' && e.status === 'PASS') : true;
        const biometricMatchPassed = facePassed && voicePassed;

        let action = 'LOCK';
        let decision: any = null;

        if (sessionId && evidences.length > 0) {
            const { AdaptiveAuthenticationService } = require('../services/adaptiveAuth.service');
            decision = await AdaptiveAuthenticationService.evaluateAuthenticationEvent(
                userId, sessionId, 'CONTINUOUS', evidences, []
            );
            action = decision.action;
        }

        const updatedSession = sessionId ? await prisma.authSession.findUnique({ where: { id: sessionId } }) : null;
        let currentStatus = updatedSession?.status || (biometricMatchPassed ? 'ACTIVE' : 'CHALLENGE_REQUIRED');

        if (biometricMatchPassed && sessionId && currentStatus !== 'LOCKED' && currentStatus !== 'RESTRICTED') {
            let forcedStatus = currentStatus;
            if (files['voice']?.[0]) {
                forcedStatus = 'VOICE_VERIFIED';
            } else if (files['face']?.[0]) {
                forcedStatus = 'FACE_VERIFIED';
            }
            if (currentStatus !== forcedStatus) {
                await prisma.authSession.update({
                    where: { id: sessionId },
                    data: { status: forcedStatus }
                });
                currentStatus = forcedStatus;
            }
        }

        let isNowLockedOut = false;
        if (biometricMatchPassed) {
            await prisma.user.update({
                where: { id: userId },
                data: { biometricAttempts: 0, biometricLockedUntil: null }
            });
        } else {
            const attempts = (user.biometricAttempts || 0) + 1;
            const updateData: any = { biometricAttempts: attempts };
            if (attempts >= 5) {
                updateData.biometricLockedUntil = new Date(Date.now() + 5 * 60 * 1000);
                isNowLockedOut = true;
            }
            await prisma.user.update({
                where: { id: userId },
                data: updateData
            });
        }

        await logEvent({
            action: biometricMatchPassed ? 'BIOMETRIC_VERIFY_PASSED' : 'BIOMETRIC_VERIFY_FAILED',
            userId,
            metadata: {
                sessionId,
                modalities: evidences.map((e) => ({
                    modality: e.modality,
                    status: e.status,
                    reason: e.metadata?.reason,
                    phraseMatched: e.metadata?.phraseMatched,
                })),
                lockoutTriggered: isNowLockedOut,
            },
            ipAddress,
        });

        if (action === 'ALLOW' || action === 'OBSERVE') {
            return res.json({
                success: biometricMatchPassed,
                status: currentStatus,
                next: null,
                evidences,
                action,
                lockout: isNowLockedOut
            });
        }

        let nextFactor = 'MFA';
        if (decision?.requiredFactors?.length > 0) {
            nextFactor = decision.requiredFactors[0];
        } else if (files['face']?.[0] && !files['voice']?.[0]) {
            nextFactor = 'VOICE';
        }

        return res.json({
            success: biometricMatchPassed,
            status: currentStatus,
            next: nextFactor,
            evidences,
            action,
            lockout: isNowLockedOut
        });
    } catch (error: any) {
        logger.error("Verification Error:", error);
        res.status(500).json({ success: false, message: "Internal biometric verification error" });
    } finally {
        cleanupFiles(allUploaded);
    }
};

export const revokeBiometric = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const ipAddress = req.ip || 'unknown';

        await prisma.biometricProfile.delete({
            where: { userId }
        });

        await prisma.enrollmentState.upsert({
            where: { userId },
            update: { faceEnrolled: false, voiceEnrolled: false },
            create: { userId, faceEnrolled: false, voiceEnrolled: false },
        });

        await prisma.user.update({
            where: { id: userId },
            data: { status: 'ENROLLMENT_REQUIRED' }
        });

        await logEvent({
            action: 'BIOMETRIC_REVOKED',
            userId,
            metadata: { sessionId: req.user?.sessionId },
            ipAddress,
        });

        res.json({ success: true, message: "Biometric authentication revoked. You must re-enroll to use it again." });
    } catch (error: any) {
        if (error.code === 'P2025') {
            return res.status(404).json({ success: false, message: "No biometric profile found to revoke." });
        }
        logger.error("Revocation Error:", error);
        res.status(500).json({ success: false, message: "Internal Server Error" });
    }
};

export const deleteBiometricData = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const ipAddress = req.ip || 'unknown';
        const now = new Date();

        await prisma.$transaction(async (tx) => {
            await tx.biometricProfile.deleteMany({ where: { userId } });
            await tx.livenessChallenge.deleteMany({ where: { userId } });
            await tx.biometricConsent.upsert({
                where: { userId },
                update: {
                    faceConsent: false,
                    voiceConsent: false,
                    behavioralConsent: false,
                    continuousCameraConsent: false,
                    withdrawnAt: now,
                    ipAddress,
                },
                create: {
                    userId,
                    faceConsent: false,
                    voiceConsent: false,
                    behavioralConsent: false,
                    continuousCameraConsent: false,
                    withdrawnAt: now,
                    ipAddress,
                },
            });
            await tx.enrollmentState.upsert({
                where: { userId },
                update: { faceEnrolled: false, voiceEnrolled: false },
                create: { userId, faceEnrolled: false, voiceEnrolled: false },
            });
            await tx.user.update({
                where: { id: userId },
                data: { status: 'ENROLLMENT_REQUIRED' },
            });
        });

        await RefreshTokenService.revokeAllUserSessions(userId, undefined, 'BIOMETRIC_DATA_DELETED');

        await logEvent({
            action: 'BIOMETRIC_DATA_DELETED',
            userId,
            metadata: { sessionId: req.user?.sessionId },
            ipAddress,
        });

        res.json({
            success: true,
            message: 'All biometric templates, challenges, and consents have been permanently deleted.',
        });
    } catch (error: any) {
        logger.error("Biometric Data Deletion Error:", error);
        res.status(500).json({ success: false, message: "Failed to delete biometric data" });
    }
};

export const getBiometricConsent = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const consent = await prisma.biometricConsent.findUnique({ where: { userId } });
        res.json({
            success: true,
            consent: consent || {
                faceConsent: false,
                voiceConsent: false,
                behavioralConsent: false,
                continuousCameraConsent: false,
                consentVersion: '1.0',
                withdrawnAt: null,
            },
        });
    } catch (error: any) {
        logger.error("Get Biometric Consent Error:", error);
        res.status(500).json({ success: false, message: "Failed to fetch consent settings" });
    }
};

export const updateBiometricConsent = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const ipAddress = req.ip || 'unknown';
        const {
            faceConsent,
            voiceConsent,
            behavioralConsent,
            continuousCameraConsent,
            withdrawAll,
        } = req.body || {};

        const now = new Date();
        const isWithdrawing = withdrawAll === true;

        const existing = await prisma.biometricConsent.findUnique({ where: { userId } });
        const nextFace = isWithdrawing ? false : (typeof faceConsent === 'boolean' ? faceConsent : (existing?.faceConsent ?? false));
        const nextVoice = isWithdrawing ? false : (typeof voiceConsent === 'boolean' ? voiceConsent : (existing?.voiceConsent ?? false));
        const nextBehavioral = isWithdrawing ? false : (typeof behavioralConsent === 'boolean' ? behavioralConsent : (existing?.behavioralConsent ?? false));
        const nextCam = isWithdrawing ? false : (typeof continuousCameraConsent === 'boolean' ? continuousCameraConsent : (existing?.continuousCameraConsent ?? false));

        const anyGranted = nextFace || nextVoice || nextBehavioral || nextCam;
        const updated = await prisma.biometricConsent.upsert({
            where: { userId },
            update: {
                faceConsent: nextFace,
                voiceConsent: nextVoice,
                behavioralConsent: nextBehavioral,
                continuousCameraConsent: nextCam,
                consentedAt: anyGranted ? (existing?.consentedAt || now) : existing?.consentedAt,
                withdrawnAt: anyGranted ? null : now,
                ipAddress,
            },
            create: {
                userId,
                faceConsent: nextFace,
                voiceConsent: nextVoice,
                behavioralConsent: nextBehavioral,
                continuousCameraConsent: nextCam,
                consentedAt: anyGranted ? now : null,
                withdrawnAt: anyGranted ? null : now,
                ipAddress,
            },
        });

        await logEvent({
            action: 'BIOMETRIC_CONSENT_UPDATED',
            userId,
            metadata: {
                faceConsent: nextFace,
                voiceConsent: nextVoice,
                behavioralConsent: nextBehavioral,
                continuousCameraConsent: nextCam,
                withdrawnAll: !anyGranted,
            },
            ipAddress,
        });

        res.json({ success: true, consent: updated });
    } catch (error: any) {
        logger.error("Update Biometric Consent Error:", error);
        res.status(500).json({ success: false, message: "Failed to update consent settings" });
    }
};

export const getBiometricStats = async (req: Request, res: Response) => {
    const totalEnrolled = await prisma.biometricProfile.count();
    res.json({ success: true, stats: { totalEnrolled } });
};

export const getBiometricHealth = async (req: Request, res: Response) => {
    try {
        const health = await BiometricService.getHealth();
        res.json(health);
    } catch (error: any) {
        logger.warn('[Biometric Health] Biometric service unreachable or not ready:', error.message);
        res.status(503).json({
            status: 'unavailable',
            service: 'bioshield-biometric-engine',
            faceDetector: 'unavailable',
            faceEmbeddingModel: 'unavailable',
            voiceModel: 'unavailable',
        });
    }
};

export const analyzeBiometricFrame = async (req: Request, res: Response) => {
    const file = req.file;
    try {
        if (!file) {
            return res.status(400).json({ status: 'error', message: 'Image frame is required', face_count: 0, quality_metrics: {} });
        }
        const fileCheck = BiometricService.validateUploadedFile(file.path, 'IMAGE');
        if (!fileCheck.valid) {
            return res.status(400).json({ status: 'error', message: fileCheck.reason || 'Invalid image frame', face_count: 0, quality_metrics: {} });
        }
        const requestId = (req.headers['x-request-id'] as string) || '';
        const data = await BiometricService.analyzeFrame(file.path, requestId);
        return res.json(data);
    } catch (error: any) {
        logger.warn('[Analyze Frame] Proxy failed:', error.message);
        return res.status(503).json({ status: 'error', message: 'Biometric frame analysis unavailable', face_count: 0, quality_metrics: {} });
    } finally {
        cleanupFiles([file]);
    }
};

export const extractFaceFeatures = async (req: Request, res: Response) => {
    const file = req.file;
    try {
        if (!file) {
            return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: 'Image file is required.' } });
        }
        const fileCheck = BiometricService.validateUploadedFile(file.path, 'IMAGE');
        if (!fileCheck.valid) {
            return res.status(400).json({ error: { code: 'INVALID_IMAGE', message: fileCheck.reason || 'Invalid image file.' } });
        }
        const data = await BiometricService.extractFaceRaw(file.path);
        // Never return raw biometric embedding vectors to untrusted client JS
        return res.json({
            success: true,
            embeddingExtracted: Array.isArray(data.embedding) && data.embedding.length > 0,
            vectorDim: data.vector_dim || (Array.isArray(data.embedding) ? data.embedding.length : 0),
            faceCount: data.faceCount || data.face_count || 1,
            quality: data.quality,
            quality_metrics: data.quality_metrics,
            engine: data.engine || 'InsightFace',
        });
    } catch (error: any) {
        if (error.response) {
            return res.status(error.response.status).json(error.response.data);
        }
        return res.status(503).json({ error: { code: 'BIOMETRIC_ENGINE_UNAVAILABLE', message: 'Biometric engine unavailable' } });
    } finally {
        cleanupFiles([file]);
    }
};
