import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import request from 'supertest';
import speakeasy from 'speakeasy';
import app from '../src/index';
import prisma from '../src/prisma';
import { generateToken } from '../src/authUtils';
import { analyzeBehavior } from '../src/behavioral';
import { BiometricService } from '../src/services/biometric.service';
import { ChallengeService } from '../src/services/challenge.service';
import { CryptoService } from '../src/services/crypto.service';
import { FusionEngineService } from '../src/services/fusion.service';
import { AdaptiveAuthenticationService } from '../src/services/adaptiveAuth.service';
import { NormalizedEvidence } from '../src/types/evidence';

const buildFaceEmbedding = (hotIdx: number): number[] => {
    const vec = new Array<number>(512).fill(0);
    vec[hotIdx % 512] = 0.8;
    vec[(hotIdx + 1) % 512] = 0.6;
    return vec;
};

const buildVoiceEmbedding = (hotIdx: number): number[] => {
    const vec = new Array<number>(192).fill(0);
    vec[hotIdx % 192] = 0.8;
    vec[(hotIdx + 1) % 192] = 0.6;
    return vec;
};

const makeFaceEvidence = (
    embedding: number[] | null,
    overrides: Partial<NormalizedEvidence> = {}
): NormalizedEvidence => ({
    source: 'BiometricService',
    category: 'HUMAN',
    modality: 'FACE',
    status: embedding ? 'PASS' : 'FAIL',
    confidence: embedding ? 0.92 : 0,
    quality: 90,
    timestamp: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    modelVersion: 'insightface-buffalo_l',
    isSpoofed: false,
    isContradictory: false,
    metadata: {
        rawEmbedding: embedding,
        padCapability: 'HEURISTIC_MOTION_VARIANCE_ONLY',
        antiSpoofVerified: false,
    },
    ...overrides,
});

const makeVoiceEvidence = (
    embedding: number[] | null,
    overrides: Partial<NormalizedEvidence> = {}
): NormalizedEvidence => ({
    source: 'BiometricService',
    category: 'HUMAN',
    modality: 'VOICE',
    status: embedding ? 'PASS' : 'FAIL',
    confidence: embedding ? 0.91 : 0,
    quality: 88,
    timestamp: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    modelVersion: 'speechbrain-ecapa-voxceleb',
    isSpoofed: false,
    isContradictory: false,
    metadata: {
        rawEmbedding: embedding,
        speechDetected: true,
        antiSpoofVerified: false,
    },
    ...overrides,
});

describe('Checkpoint 4 — Biometric & Continuous Auth Security Regression Suite', () => {
    jest.setTimeout(60000);

    const createdUserIds: string[] = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp4-bio-tests-'));
    const validJpgPath = path.join(tempDir, 'valid-face.jpg');
    const validWavPath = path.join(tempDir, 'valid-voice.wav');
    const spoofedJpgPath = path.join(tempDir, 'spoofed.jpg');

    beforeAll(() => {
        // Valid JPEG magic bytes (FF D8 FF E0) padded to >= 256 bytes
        const jpgBuf = Buffer.alloc(256, 0x11);
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).copy(jpgBuf, 0);
        fs.writeFileSync(validJpgPath, jpgBuf);
        // Valid RIFF....WAVE magic bytes padded to >= 256 bytes
        const wavHeader = Buffer.alloc(256, 0x00);
        wavHeader.write('RIFF', 0, 'ascii');
        wavHeader.writeUInt32LE(248, 4);
        wavHeader.write('WAVE', 8, 'ascii');
        wavHeader.write('fmt ', 12, 'ascii');
        wavHeader.writeUInt32LE(16, 16);
        wavHeader.writeUInt16LE(1, 20);
        wavHeader.writeUInt16LE(1, 22);
        wavHeader.writeUInt32LE(16000, 24);
        wavHeader.write('data', 36, 'ascii');
        wavHeader.writeUInt32LE(212, 40);
        fs.writeFileSync(validWavPath, wavHeader);
        // Malicious/invalid magic bytes disguised as .jpg
        fs.writeFileSync(spoofedJpgPath, Buffer.from('%PDF-1.7-NOT_AN_IMAGE_' + 'X'.repeat(100), 'utf8'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        if (createdUserIds.length > 0) {
            await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.securityEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.livenessChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.emailOtpChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustedDevice.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.recoveryCode.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.biometricConsent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.biometricProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentState.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.totpSecret.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.authSession.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const createUserAndSession = async (opts: {
        status?: 'ACTIVE' | 'ENROLLMENT_REQUIRED';
        sessionStatus?: string;
        authAgeSeconds?: number;
    } = {}) => {
        const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const passwordHash = await CryptoService.hashPassword('StrongPassword123!');
        const totpSecret = CryptoService.encryptTotpSecret(speakeasy.generateSecret({ length: 20 }).base32, 1);

        const user = await prisma.user.create({
            data: {
                email: `cp4-${suffix}@example.com`,
                fullName: 'CP4 Biometric User',
                passwordHash,
                role: 'USER',
                status: opts.status ?? 'ACTIVE',
                emailVerified: true,
                mfaEnabled: true,
                totpSecret: {
                    create: {
                        secretCiphertext: totpSecret,
                        keyVersion: 1,
                        enabled: true,
                        verifiedAt: new Date(),
                    },
                },
            },
        });
        createdUserIds.push(user.id);

        const authTime = Math.floor((Date.now() - (opts.authAgeSeconds ?? 0) * 1000) / 1000);
        const session = await prisma.authSession.create({
            data: {
                userId: user.id,
                ipAddress: '127.0.0.1',
                device: 'CP4 Test Suite',
                status: opts.sessionStatus ?? 'ACTIVE',
                trustState: 'TRUSTED',
                isActive: true,
                isSuccessful: true,
                expiresAt: new Date(Date.now() + 3600_000),
                lastAuthenticatedAt: new Date(authTime * 1000),
                lastActivityAt: new Date(),
            },
        });

        const token = generateToken({
            id: user.id,
            email: user.email,
            role: user.role,
            sessionId: session.id,
            authTime,
        });

        return { user, session, token };
    };

    describe('1. Biometric Enrollment Auth, Consent, Magic Bytes & Duplicate Detection', () => {
        it('rejects unauthenticated biometric registration', async () => {
            const res = await request(app)
                .post('/api/biometric/register')
                .send({});

            expect(res.status).toBe(401);
        });

        it('rejects enrollment when explicit consent is missing or declined', async () => {
            const { token } = await createUserAndSession();

            const missingConsent = await request(app)
                .post('/api/biometric/register')
                .set('Authorization', `Bearer ${token}`)
                .attach('face', validJpgPath);
            expect(missingConsent.status).toBe(403);

            const declinedConsent = await request(app)
                .post('/api/biometric/register')
                .set('Authorization', `Bearer ${token}`)
                .field('consentAccepted', 'false')
                .attach('face', validJpgPath);
            expect(declinedConsent.status).toBe(403);
        });

        it('rejects files with spoofed MIME extensions / invalid magic bytes', async () => {
            const validation = BiometricService.validateUploadedFile(spoofedJpgPath, 'IMAGE');
            expect(validation.valid).toBe(false);

            const { token } = await createUserAndSession();
            const res = await request(app)
                .post('/api/biometric/register')
                .set('Authorization', `Bearer ${token}`)
                .field('consentAccepted', 'true')
                .attach('face', spoofedJpgPath, { filename: 'evil.jpg', contentType: 'image/jpeg' });

            expect(res.status).toBe(400);
        });

        it('enrolls face cleanly without leaking rawEmbedding and blocks cross-account duplicate templates (409)', async () => {
            const userA = await createUserAndSession();
            const userB = await createUserAndSession();
            const sharedEmbedding = buildFaceEmbedding(10);

            jest.spyOn(BiometricService, 'extractFace').mockImplementation(async () =>
                makeFaceEvidence(sharedEmbedding)
            );
            jest.spyOn(BiometricService, 'extractVoice').mockImplementation(async () =>
                makeVoiceEvidence(buildVoiceEmbedding(20))
            );

            const enrollA = await request(app)
                .post('/api/biometric/register')
                .set('Authorization', `Bearer ${userA.token}`)
                .field('consentAccepted', 'true')
                .attach('face', validJpgPath);

            expect(enrollA.status).toBe(200);
            expect(enrollA.body.success).toBe(true);
            expect(JSON.stringify(enrollA.body)).not.toContain('rawEmbedding');

            const enrollB = await request(app)
                .post('/api/biometric/register')
                .set('Authorization', `Bearer ${userB.token}`)
                .field('consentAccepted', 'true')
                .attach('face', validJpgPath);

            expect(enrollB.status).toBe(409);

            const dupEvent = await prisma.securityEvent.findFirst({
                where: { userId: userB.user.id },
                orderBy: { createdAt: 'desc' },
            });
            expect(dupEvent).not.toBeNull();
        });
    });

    describe('2. Voice Enrollment Token Binding, Ownership, Replay & Expiration', () => {
        it('binds validate-voice-sample tokens to userId + challengeId and rejects cross-user / forged / replayed tokens', async () => {
            const userA = await createUserAndSession();
            const userB = await createUserAndSession();

            const ch1 = await ChallengeService.createVoiceChallenge(undefined, userA.user.id);
            const ch2 = await ChallengeService.createVoiceChallenge(undefined, userA.user.id);
            const ch3 = await ChallengeService.createVoiceChallenge(undefined, userA.user.id);

            const extractVoiceSpy = jest.spyOn(BiometricService, 'extractVoice').mockImplementation(async () =>
                makeVoiceEvidence(buildVoiceEmbedding(50), {
                    metadata: {
                        rawEmbedding: buildVoiceEmbedding(50),
                        speechDetected: true,
                        antiSpoofVerified: false,
                        rawText: ch1.phrase,
                        normalizedText: ch1.phrase,
                    },
                })
            );

            const validateRes1 = await request(app)
                .post('/api/biometric/validate-voice-sample')
                .set('Authorization', `Bearer ${userA.token}`)
                .field('challengeId', ch1.challengeId)
                .field('nonce', ch1.nonce)
                .field('consentAccepted', 'true')
                .attach('voice', validWavPath);

            expect(validateRes1.status).toBe(200);
            expect(typeof validateRes1.body.sample).toBe('string');
            expect(Array.isArray(validateRes1.body.sample)).toBe(false);
            expect(JSON.stringify(validateRes1.body)).not.toContain('rawEmbedding');

            // Cross-user IDOR attempt: User B submits User A's encrypted sample
            const idorRes = await request(app)
                .post('/api/biometric/finalize-voice-enrollment')
                .set('Authorization', `Bearer ${userB.token}`)
                .send({
                    consentAccepted: true,
                    samples: [validateRes1.body.sample, validateRes1.body.sample, validateRes1.body.sample],
                });
            expect(idorRes.status).toBe(400);

            // Unbound legacy raw array rejected
            const rawArrayRes = await request(app)
                .post('/api/biometric/finalize-voice-enrollment')
                .set('Authorization', `Bearer ${userA.token}`)
                .send({
                    consentAccepted: true,
                    samples: [buildVoiceEmbedding(50), buildVoiceEmbedding(50), buildVoiceEmbedding(50)],
                });
            expect(rawArrayRes.status).toBe(400);

            // Replay same challenge token 3 times rejected
            const replayRes = await request(app)
                .post('/api/biometric/finalize-voice-enrollment')
                .set('Authorization', `Bearer ${userA.token}`)
                .send({
                    consentAccepted: true,
                    samples: [validateRes1.body.sample, validateRes1.body.sample, validateRes1.body.sample],
                });
            expect(replayRes.status).toBe(400);

            // Distinct valid challenges (minimum 5 samples required) finalize successfully
            const extraChallenges = [ch2, ch3,
                await ChallengeService.createVoiceChallenge(undefined, userA.user.id),
                await ChallengeService.createVoiceChallenge(undefined, userA.user.id),
            ];
            const extraSamples: string[] = [];
            for (const ch of extraChallenges) {
                extractVoiceSpy.mockImplementationOnce(async () =>
                    makeVoiceEvidence(buildVoiceEmbedding(50), {
                        metadata: {
                            rawEmbedding: buildVoiceEmbedding(50),
                            speechDetected: true,
                            antiSpoofVerified: false,
                            rawText: ch.phrase,
                            normalizedText: ch.phrase,
                        },
                    })
                );
                const sampleRes = await request(app)
                    .post('/api/biometric/validate-voice-sample')
                    .set('Authorization', `Bearer ${userA.token}`)
                    .field('challengeId', ch.challengeId)
                    .field('nonce', ch.nonce)
                    .field('consentAccepted', 'true')
                    .attach('voice', validWavPath);
                expect(sampleRes.status).toBe(200);
                extraSamples.push(sampleRes.body.sample);
            }

            const finalizeOk = await request(app)
                .post('/api/biometric/finalize-voice-enrollment')
                .set('Authorization', `Bearer ${userA.token}`)
                .send({
                    consentAccepted: true,
                    samples: [validateRes1.body.sample, ...extraSamples],
                });
            expect(finalizeOk.status).toBe(200);
            expect(finalizeOk.body.success).toBe(true);
        });
    });

    describe('3. Biometric Verification, Challenge Binding, Lockout & Python Fail-Closed Handling', () => {
        it('rejects UNAVAILABLE biometric backend, enforces lockout after 5 failures, and never exposes rawEmbedding', async () => {
            const { user, token } = await createUserAndSession();
            const genuineFace = buildFaceEmbedding(77);

            await prisma.biometricConsent.create({
                data: {
                    userId: user.id,
                    faceConsent: true,
                    voiceConsent: true,
                    behavioralConsent: false,
                    continuousCameraConsent: false,
                },
            });
            await prisma.biometricProfile.create({
                data: {
                    userId: user.id,
                    faceTemplate: CryptoService.encryptTemplate(JSON.stringify(genuineFace)),
                    faceConsentAt: new Date(),
                    consentVersion: 'v2-2026-12',
                },
            });

            // Simulate Python 503 UNAVAILABLE via direct BiometricService check
            const axiosReqSpy = jest.spyOn(axios, 'request').mockRejectedValue({
                response: { status: 503, data: { detail: 'Models loading' } },
                message: 'Service Unavailable',
            });
            const unavailableEvidence = await BiometricService.extractFace(validJpgPath);
            expect(unavailableEvidence.status).toBe('UNAVAILABLE');
            axiosReqSpy.mockRestore();

            // Simulate malformed embedding dimension from Python -> rejected
            expect(BiometricService.isValidEmbedding(new Array(10).fill(0.5), 512)).toBe(false);
            expect(BiometricService.isValidEmbedding(new Array(512).fill(0), 512)).toBe(false);

            // Impostor verify failures lead to biometric lockout after 5 attempts
            jest.spyOn(BiometricService, 'analyzeLivenessSequence').mockImplementation(async () =>
                makeFaceEvidence(buildFaceEmbedding(300))
            );
            jest.spyOn(BiometricService, 'extractFace').mockImplementation(async () =>
                makeFaceEvidence(buildFaceEmbedding(300))
            );

            const challengeSess = await prisma.authSession.create({
                data: {
                    userId: user.id,
                    ipAddress: '127.0.0.1',
                    device: 'Verify Test',
                    status: 'CHALLENGE_REQUIRED',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 600_000),
                },
            });

            // 5 failed attempts trigger lockout
            for (let i = 0; i < 5; i++) {
                const liveness = await ChallengeService.createChallenge(challengeSess.id, user.id);
                const failRes = await request(app)
                    .post('/api/biometric/verify')
                    .set('x-session-id', challengeSess.id)
                    .field('challengeId', liveness.challengeId)
                    .field('nonce', liveness.nonce)
                    .attach('face', validJpgPath);

                expect([200, 401, 403]).toContain(failRes.status);
                expect(failRes.body.success).toBe(false);
                expect(JSON.stringify(failRes.body)).not.toContain('rawEmbedding');
            }

            // 6th attempt immediately returns 403 lockout even with genuine vector
            jest.spyOn(BiometricService, 'analyzeLivenessSequence').mockImplementation(async () =>
                makeFaceEvidence(genuineFace)
            );
            jest.spyOn(BiometricService, 'extractFace').mockImplementation(async () =>
                makeFaceEvidence(genuineFace)
            );
            const sixthChallenge = await ChallengeService.createChallenge(challengeSess.id, user.id);
            const lockedRes = await request(app)
                .post('/api/biometric/verify')
                .set('x-session-id', challengeSess.id)
                .field('challengeId', sixthChallenge.challengeId)
                .field('nonce', sixthChallenge.nonce)
                .attach('face', validJpgPath);

            expect(lockedRes.status).toBe(403);
            expect(lockedRes.body.lockout).toBe(true);

            // Reusing consumed challenge fails cleanly when not locked
            const user2 = await createUserAndSession();
            await prisma.biometricProfile.create({
                data: {
                    userId: user2.user.id,
                    faceTemplate: CryptoService.encryptTemplate(JSON.stringify(buildFaceEmbedding(15))),
                    faceConsentAt: new Date(),
                    consentVersion: 'v2-2026-12',
                },
            });
            const chSess2 = await prisma.authSession.create({
                data: {
                    userId: user2.user.id,
                    ipAddress: '127.0.0.1',
                    device: 'Replay Challenge Test',
                    status: 'CHALLENGE_REQUIRED',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 600_000),
                },
            });
            const onceCh = await ChallengeService.createChallenge(chSess2.id, user2.user.id);
            await ChallengeService.verifyAndConsumeChallenge(onceCh.challengeId, onceCh.nonce, chSess2.id);

            const replayVerify = await request(app)
                .post('/api/biometric/verify')
                .set('x-session-id', chSess2.id)
                .field('challengeId', onceCh.challengeId)
                .field('nonce', onceCh.nonce)
                .attach('face', validJpgPath);
            expect(replayVerify.status).toBe(400);
            expect(token.length).toBeGreaterThan(10);
        });
    });

    describe('4. Consent Lifecycle, Recent-Auth Deletion & Continuous Auth Hardening', () => {
        it('persists granular consent, blocks stale DELETE /profile, and erases biometric templates on recent auth', async () => {
            const { user } = await createUserAndSession({ authAgeSeconds: 1800 });
            const staleSession = await prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
            const staleToken = generateToken({
                id: user.id,
                email: user.email,
                role: user.role,
                sessionId: staleSession.id,
                authTime: Math.floor((Date.now() - 1800_000) / 1000),
            });

            // Granular consent update
            const putConsent = await request(app)
                .put('/api/biometric/consent')
                .set('Authorization', `Bearer ${staleToken}`)
                .send({ faceConsent: true, behavioralConsent: true, continuousCameraConsent: false });
            expect(putConsent.status).toBe(200);
            expect(putConsent.body.consent.faceConsent).toBe(true);
            expect(putConsent.body.consent.behavioralConsent).toBe(true);
            expect(putConsent.body.consent.continuousCameraConsent).toBe(false);

            const getConsent = await request(app)
                .get('/api/biometric/consent')
                .set('Authorization', `Bearer ${staleToken}`);
            expect(getConsent.status).toBe(200);
            expect(getConsent.body.consent.faceConsent).toBe(true);

            await prisma.biometricProfile.create({
                data: {
                    userId: user.id,
                    faceTemplate: CryptoService.encryptTemplate(JSON.stringify(buildFaceEmbedding(99))),
                    faceConsentAt: new Date(),
                    consentVersion: 'v2-2026-12',
                },
            });

            // Stale session blocked from destructive deletion
            const staleDelete = await request(app)
                .delete('/api/biometric/profile')
                .set('Authorization', `Bearer ${staleToken}`);
            expect(staleDelete.status).toBe(403);

            // Fresh authentication allows deletion
            const fresh = await createUserAndSession({ authAgeSeconds: 5 });
            await prisma.biometricProfile.create({
                data: {
                    userId: fresh.user.id,
                    faceTemplate: CryptoService.encryptTemplate(JSON.stringify(buildFaceEmbedding(120))),
                    faceConsentAt: new Date(),
                    consentVersion: 'v2-2026-12',
                },
            });

            const deleteOk = await request(app)
                .delete('/api/biometric/profile')
                .set('Authorization', `Bearer ${fresh.token}`);
            expect(deleteOk.status).toBe(200);

            const profileAfter = await prisma.biometricProfile.findUnique({ where: { userId: fresh.user.id } });
            const consentAfter = await prisma.biometricConsent.findUnique({ where: { userId: fresh.user.id } });
            const userAfter = await prisma.user.findUnique({ where: { id: fresh.user.id } });
            expect(profileAfter).toBeNull();
            expect(consentAfter?.withdrawnAt).not.toBeNull();
            expect(consentAfter?.faceConsent).toBe(false);
            expect(userAfter?.status).toBe('ENROLLMENT_REQUIRED');
        });

        it('rejects unconsented continuous webcam verification and enforces safe Fusion/Continuous state transitions', async () => {
            const { user, session, token } = await createUserAndSession();
            await prisma.biometricConsent.create({
                data: {
                    userId: user.id,
                    faceConsent: true,
                    voiceConsent: false,
                    behavioralConsent: true,
                    continuousCameraConsent: false,
                },
            });

            const extractFaceSpy = jest.spyOn(BiometricService, 'extractFace');
            const unconsentedCam = await request(app)
                .post('/api/auth/continuous-verify')
                .set('Authorization', `Bearer ${token}`)
                .attach('face', validJpgPath);
            expect(unconsentedCam.status).toBe(200);
            expect(extractFaceSpy).not.toHaveBeenCalled();
            extractFaceSpy.mockRestore();

            // Behavioral analyzer never triggers false bot anomaly on empty / insufficient sample, and flags malformed client numbers safely
            const emptyBeh = analyzeBehavior(null);
            expect(emptyBeh.sufficientEvidence).toBe(false);
            expect(emptyBeh.isAnomalous).toBe(false);

            const malformedBeh = analyzeBehavior({ interactionTimeMs: -50, mousePathEfficiency: Number.NaN });
            expect(malformedBeh.isBot).toBe(false);
            expect(malformedBeh.isAnomalous).toBe(true);
            expect(malformedBeh.riskSeverity).toBe(25);

            // FusionEngineService fails closed on empty / malformed / weak confidence
            const emptyFusion = await FusionEngineService.evaluate([]);
            expect(emptyFusion.decision).not.toBe('MATCH');

            const weakFusion = await FusionEngineService.evaluate([
                makeFaceEvidence(buildFaceEmbedding(1), { status: 'PASS', confidence: 0.35 }),
            ]);
            expect(weakFusion.decision).not.toBe('MATCH');

            // AdaptiveAuthenticationService does NOT fabricate MATCH / confidence 1.0 on empty evidence
            const passiveClean = await createUserAndSession();
            const passiveDecision = await AdaptiveAuthenticationService.evaluateAuthenticationEvent(
                passiveClean.user.id,
                passiveClean.session.id,
                'CONTINUOUS',
                [],
                []
            );
            expect(passiveDecision.action).toBe('OBSERVE');
            expect(passiveDecision.continuousState).toBe('NORMAL');
            const sessionAfterPassive = await prisma.authSession.findUniqueOrThrow({ where: { id: passiveClean.session.id } });
            expect(sessionAfterPassive.continuousState).toBe('NORMAL');

            // Explicit spoof triggers RESTRICTED state + CONTINUOUS_STATE_TRANSITION audit log
            const spoofDecision = await AdaptiveAuthenticationService.evaluateAuthenticationEvent(
                user.id,
                session.id,
                'CONTINUOUS',
                [makeFaceEvidence(buildFaceEmbedding(1), { status: 'FAIL', isSpoofed: true, confidence: 0.1 })],
                [{ type: 'SECURITY_EVENT', severity: 100, timestamp: new Date(), description: 'Presentation attack' }]
            );
            expect(spoofDecision.continuousState).toBe('REVOKED');

            const audit = await prisma.auditLog.findFirst({
                where: { userId: user.id, action: 'CONTINUOUS_STATE_TRANSITION' },
                orderBy: { createdAt: 'desc' },
            });
            expect(audit).not.toBeNull();
        });
    });
});
